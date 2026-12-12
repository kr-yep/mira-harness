import {test,assert,mkdtempSync,writeFileSync,readFileSync,rmSync,join,resolve,sep,tmpdir,createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools,openMain,OpenRouterBudget,digest,artifactHash,call,finish,lastResult,setup} from './main.shared.mjs';

test('Main blocks the third identical tool call in transcript order and resets at the next owner message',async t=>{
 const read={id:'source',startLine:1,maxLines:1};
 const repeated=fauxAssistantMessage([fauxToolCall('read_context',read),
  fauxToolCall('read_context',{maxLines:1,id:'source',startLine:1}),fauxToolCall('read_context',read)],{stopReason:'toolUse'});
 let results;
 const f=await setup(t,[repeated,c=>{results=c.messages.filter(m=>m.role==='toolResult');return finish('stopped repeating');}]);
 assert.equal((await f.main.run('one','Read the source')).message,'stopped repeating');
 assert.deepEqual(results.map(m=>m.isError),[false,false,true]);
 assert.match(results[2].content[0].text,/loop-guard: repeated identical tool call/);
 assert.equal(f.main.journal.entries('evidence:').length,2);
 await f.reopen();
 f.faux.setResponses([call('read_context',read),c=>finish(lastResult(c).text)]);
 assert.equal((await f.main.run('two','Read the source again')).message,'current requirement: red');
});

test('local Main executes 40 distinct tool calls in an owner turn and blocks further tools',async t=>{
 const faux=fauxProvider({provider:'local-openai',api:'local-tool-guard-test',tokensPerSecond:0});
 const models=createModels();models.setProvider(faux.provider);
 const f=await setup(t,[],{models,grant:{id:'tool-cap',provider:'local-openai',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:8}});
 const lines=Array.from({length:42},(_,i)=>`Line ${i+1}`);
 writeFileSync(f.source,lines.join('\n'));
 const reads=lines.map((_,i)=>fauxToolCall('read_context',{id:'source',startLine:i+1,maxLines:1}));
 let results;
 faux.setResponses([fauxAssistantMessage(reads.slice(0,39),{stopReason:'toolUse'}),
  fauxAssistantMessage(reads.slice(39),{stopReason:'toolUse'}),
  c=>{results=c.messages.filter(m=>m.role==='toolResult');return finish('summarized');}]);
 assert.equal((await f.main.run('one','Inspect the source')).message,'summarized');
 assert.equal(results.length,42);
 assert.deepEqual(results.slice(0,40).map(m=>JSON.parse(m.content[0].text).text),lines.slice(0,40));
 for(const result of results.slice(40)){
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/turn-tool-limit: active turn reached tool limit/);
 }
 assert.equal(f.main.journal.entries('evidence:').length,40);
});


test('main answers without delegation, persists conversation and deduplicates user input',async t=>{
 const f=await setup(t,[c=>{assert.match(JSON.stringify(c),/Mira main policy/);assert.ok(!JSON.stringify(c).includes('[bounded-execution]'));return finish('first');},c=>{assert.ok(c.messages.some(m=>m.role==='user'&&JSON.stringify(m).includes('hello')));assert.ok(JSON.stringify(c.messages).includes('first'),'the active revision retains its own conversation');return finish('second');}]);
 assert.equal((await f.main.run('one','hello')).message,'first');const id=f.main.conversationId;
 await f.reopen();assert.equal(f.main.conversationId,id);
 assert.equal((await f.main.run('one','hello')).message,'first');assert.equal(f.faux.state.callCount,1);
 await assert.rejects(f.main.run('one','different'),/conflict/);
 assert.equal((await f.main.run('two','continue')).message,'second');
});

test('main sees only source index until it selects content',async t=>{
 const f=await setup(t,[c=>{
  assert.ok(!JSON.stringify(c).includes('current requirement: red'));return call('read_context',{id:'source',maxLines:1});
 },c=>{const r=lastResult(c);assert.equal(r.text,'current requirement: red');assert.equal(r.truncated,true);return finish('red',[r.receiptId]);}]);
 const result=await f.main.run('one','read the requirement');assert.deepEqual(result,{state:'answered',message:'red'});
});

test('Main lazily reads an admitted skill and explicit reference without exposing host paths',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-main-skill-')),path=join(root,'SKILL.md'),ref=join(root,'ref.md');
 t.after(()=>rmSync(root,{recursive:true,force:true}));writeFileSync(path,'SKILL BODY');writeFileSync(ref,'REFERENCE BODY');
 const sources=[{id:'skill-one',path,description:'Use for diagrams',skill:{name:'diagram',entryId:'skill-one',contentHash:digest('SKILL BODY')}},
  {id:'ref-one',path:ref,description:'Reference example',skill:{name:'diagram',entryId:'skill-one',contentHash:digest('REFERENCE BODY')}}];
 const f=await setup(t,[c=>{
  const text=JSON.stringify(c);assert.match(text,/Use for diagrams/);assert.ok(!text.includes('SKILL BODY'));assert.ok(!text.includes('REFERENCE BODY'));
  assert.ok(!text.includes(JSON.stringify(path).slice(1,-1)));return call('read_context',{id:'skill-one'});
 },c=>{assert.equal(lastResult(c).text,'SKILL BODY');return call('read_context',{id:'ref-one'});},c=>finish('used reference',[lastResult(c).receiptId])],{sources});
 assert.equal((await f.main.run('one','Use the diagram skill')).state,'answered');
});
test('reference changed before its first read is rejected instead of silently using unadmitted bytes',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-main-skill-')),path=join(root,'SKILL.md'),ref=join(root,'ref.md');
 t.after(()=>rmSync(root,{recursive:true,force:true}));writeFileSync(path,'SKILL BODY');writeFileSync(ref,'APPROVED REFERENCE');
 const sources=[{id:'skill-one',path,description:'Procedure',skill:{name:'sample',entryId:'skill-one',contentHash:digest('SKILL BODY')}},
  {id:'ref-one',path:ref,description:'Reference',skill:{name:'sample',entryId:'skill-one',contentHash:digest('APPROVED REFERENCE')}}];
 const f=await setup(t,[call('read_context',{id:'skill-one'}),()=>{writeFileSync(ref,'UNADMITTED REPLACEMENT');return call('read_context',{id:'ref-one'});},c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/skill-source-changed-reload-host/);assert.ok(!JSON.stringify(c).includes('UNADMITTED REPLACEMENT'));
  return fauxAssistantMessage('Reference needs host reload');
 }],{sources});
 assert.equal((await f.main.run('one','Use reference')).state,'answered');
});
test('Main resource reads expose live local counts and actual tools, not credentials or invented routes',async t=>{
 const f=await setup(t,[call('read_resources',{}),c=>{
  const r=lastResult(c);assert.equal(r.main.counted,1);assert.equal(r.main.remainingCalls,7);
  assert.equal(r.main.accountQuota,'not-observed');assert.deepEqual(r.workers,{agy:null,pi:null});
  assert.ok(r.tools.includes('read_resources'));assert.ok(!r.tools.includes('start_pi'));
  assert.equal(r.openRouter.connected,false);assert.equal(r.openRouter.spentUsd,null);
  assert.ok(!JSON.stringify(r).includes(f.source));return finish('resource-aware');
 }]);
 assert.equal(f.main.status().resources.main.counted,0);assert.equal(f.faux.state.callCount,0);
 await f.main.run('one','inspect resources');assert.equal(f.main.status().resources.main.counted,2);
 await f.reopen();assert.equal(f.main.status().resources.main.counted,2);assert.equal(f.faux.state.callCount,2);
});

test('work usage is scoped and read-only after replay',async t=>{
 const f=await setup(t,[call('read_resources',{}),finish()]);
 await f.main.run('one','simple answer');const usage=f.main.usage();
 assert.equal(usage.requestCount,2);assert.equal(usage.groups[0].route,'main');
 assert.equal(usage.actualCostUsd.knownTotal,null);
 assert.equal(f.main.status().resources.workUsage.requests,undefined);
 await f.reopen();await f.main.run('one','simple answer');assert.deepEqual(f.main.usage(),usage);
 assert.equal(f.faux.state.callCount,2);
});

test('a conversation stored under on-demand tool disclosure reopens with the full tool list',async t=>{
 const {Harness,createRegistry}=await import('@earendil-works/pi-durable');
 const {openNodeSqliteStorage}=await import('@earendil-works/pi-durable/storage/sqlite/node');
 const offered=c=>getCurrentTools(c.messages).map(t=>t.name);
 const f=await setup(t,[c=>{assert.ok(offered(c).includes('read_context'));return finish('before');},
  c=>{assert.ok(offered(c).includes('read_context'),JSON.stringify(offered(c)));assert.ok(offered(c).includes('read_resources'));return call('read_context',{id:'source'});},
  c=>finish('after',[lastResult(c).receiptId])]);
 assert.equal((await f.main.run('legacy-one','Hello')).message,'before');
 const key='conversation:work:1',conversationId=f.main.journal.get(key);
 // Rows an on-demand conversation stored before disclosure was removed: the marker, a selection and a narrowed SDK filter.
 f.main.journal.fixed('tool-disclosure:'+key,{mode:'on-demand-v1',bootstrap:[{id:'read_resources',contractHash:'0'.repeat(64)}]});
 f.main.journal.fixed('tool-disclosure:'+key+':selected:read_resources',{id:'read_resources',contractHash:'0'.repeat(64)});
 await f.main.close();
 const ctx={signal:new AbortController().signal};
 const harness=await Harness.open(await openNodeSqliteStorage(join(f.dir,'durable.sqlite')),{models:f.options.models,registry:createRegistry([])},ctx);
 try{const conversation=await harness.conversation(conversationId,ctx);await conversation.configure({tools:[{name:'read_resources'}]},ctx);}
 finally{await harness.close(ctx);}
 await f.reopen();
 assert.equal((await f.main.run('legacy-two','Read the source')).message,'after');
});

test('Main can queue agy clarification while dispatch capacity is full without starting another send early',async t=>{
 let release,parentId,followupId,sends=0;
 const gate=new Promise(resolve=>{release=resolve;});
 const safety=setTimeout(()=>release(),10000);t.after(()=>{clearTimeout(safety);release();});
 const f=await setup(t,[call('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'Bounded candidate'}),c=>{
  parentId=lastResult(c).requestId;
  assert.equal(sends,1);return call('message_agent',{requestId:parentId,brief:'Same-task clarification'});
 },c=>{
  const receipt=lastResult(c);assert.equal(receipt.state,'queued');followupId=receipt.requestId;
  assert.equal(sends,1);assert.equal(f.main.status().workers.length,1);release();
  return call('collect_agent',{requestId:followupId,waitMs:1000});
 },c=>{assert.equal(lastResult(c).state,'completed');assert.equal(sends,2);return finish('Clarification collected',[followupId]);}],{
  workerGrant:{id:'mailbox-capacity',expiresAt:Date.now()+1800000,maxCalls:2,maxConcurrent:1,
   executable:process.execPath,cwd:tmpdir(),models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:3000},
  approveWorker:()=>true,runWorker:async()=>{sends++;if(sends===1)await gate;return {state:'completed',
   conversationId:'01234567-89ab-cdef-0123-456789abcdef',response:'candidate',numTurns:sends,wallMs:1,stdout:'',stderr:'',exitCode:0};}});
 const result=await f.main.run('mailbox-full','Use a bounded worker and clarify its task');
 assert.equal(result.state,'answered',JSON.stringify(result));
 const before=f.faux.state.callCount;await f.reopen();await f.main.run('mailbox-full','Use a bounded worker and clarify its task');
 assert.equal(f.faux.state.callCount,before);assert.equal(sends,2);
});

test('Main observes the shared monthly ledger without gaining budget mutation tools',async t=>{
 const f=await setup(t,[call('read_resources',{}),c=>{
  const r=lastResult(c);assert.equal(r.openRouter.ledgerConfigured,true);assert.equal(r.openRouter.connected,false);
  assert.equal(r.openRouter.availableUsd,42);assert.equal(r.openRouter.spentUsd,8);
  assert.ok(!r.tools.some(name=>/confirm_opening|record_external|budget_reserve/.test(name)));
  assert.ok(!JSON.stringify(r).includes('private-opening-receipt'));return finish('month budget visible');
 }],{openRouterBudget:{monthlyLimitMicros:50_000_000}});
 assert.equal(f.main.status().resources.openRouter.state,'opening-required');
 const budget=new OpenRouterBudget(join(f.dir,'openrouter-budget.sqlite'));
 try{budget.confirmOpening({period:new Date().toISOString().slice(0,7),scope:'account',openingSpentMicros:8_000_000,evidence:'private-opening-receipt'});}
 finally{budget.close();}
 await f.main.run('one','budget status');await f.reopen();assert.equal(f.main.status().resources.openRouter.spentUsd,8);
 assert.equal(f.faux.state.callCount,2);
});

test('Main chooses an OpenRouter route, collects and reviews the candidate without forwarding private Main context',async t=>{
 let id,posts=0;const observedAt=Date.now(),modelId='test/public-model';
 const json=value=>new Response(JSON.stringify(value),{headers:{'Content-Type':'application/json'}});
 const f=await setup(t,[call('start_openrouter',{route:'public-low',brief:'public bounded task'}),c=>{
  id=lastResult(c).requestId;assert.match(id,/^or-/);return call('collect_openrouter',{requestId:id,waitMs:1000});
 },c=>{assert.equal(lastResult(c).state,'completed');assert.equal(lastResult(c).response,'public candidate');return finish('reviewed candidate',[id]);}],{
  openRouterBudget:{monthlyLimitMicros:50_000_000},openRouterWorker:{
   grant:{id:'or-grant',expiresAt:observedAt+60000,maxCalls:2,timeoutMs:2000,routes:{'public-low':{modelId,upstream:'test',maxOutputTokens:100,maxRequestMicros:1000}}},
   options:{approvePacket:packet=>packet.messages.length===1&&packet.messages[0].content==='public bounded task',
    authorize:async()=>({apiKey:'test-key',creditsOnly:true}),observeEndpoint:async()=>({modelId,canonicalId:modelId,upstream:'test',upstreamName:'Test',
     contextWindow:1000,maxOutputTokens:200,observedAt,pricing:{prompt:'0',completion:'0.000001'},supportedParameters:['max_tokens']}),
    fetchImpl:async(url,init)=>{
     if(url.endsWith('/key'))return json({data:{limit_remaining:10}});
     if(url.endsWith('/credits'))return json({data:{total_credits:10,total_usage:1}});
     if(url.includes('/generation?'))return json({data:{id:'gen_main',is_byok:false,total_cost:.00002}});
     posts++;const body=JSON.parse(init.body);assert.ok(!JSON.stringify(body).includes('private-main-only'));
     assert.deepEqual(body.messages,[{role:'user',content:'public bounded task'}]);
     return json({id:'gen_main',model:modelId,provider:'Test',usage:{cost:.00002,is_byok:false,prompt_tokens:10,completion_tokens:20},
      choices:[{finish_reason:'stop',message:{role:'assistant',content:'public candidate'}}]});
    }}
  }});
 const b=new OpenRouterBudget(join(f.dir,'openrouter-budget.sqlite'));
 try{b.confirmOpening({period:new Date().toISOString().slice(0,7),scope:'account',openingSpentMicros:0,evidence:'synthetic-opening'});}finally{b.close();}
 const result=await f.main.run('or-request','private-main-only: delegate the public task');
 assert.equal(result.state,'answered');assert.equal(result.message,'reviewed candidate');assert.equal(posts,1);
 assert.equal(f.main.status().resources.openRouter.connected,true);assert.equal(f.main.status().resources.openRouter.spentUsd,.00002);
 await f.reopen();await f.main.run('or-request','private-main-only: delegate the public task');assert.equal(posts,1);
});

test('out-of-scope context is rejected as a tool error',async t=>{
 const f=await setup(t,[call('read_context',{id:'secret'}),c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/context-not-in-scope/);return fauxAssistantMessage('source unavailable');}]);
 assert.equal((await f.main.run('one','read')).state,'answered');
});

test('host amendment invalidates old main and creates a fresh revision on reopen',async t=>{
 const f=await setup(t,[finish(),finish('new')]);await f.main.run('one','old');const id=f.main.conversationId;
 await f.main.amend();await assert.rejects(f.main.run('two','wrong'),/stale/);await f.reopen();
 assert.notEqual(f.main.conversationId,id);assert.equal(f.main.binding.revision,2);
 assert.equal((await f.main.run('two','corrected')).message,'new');
});

test('amendment preserves requirements but isolates prior replies until an explicit scoped history read',async t=>{
 const f=await setup(t,[finish('Proposal: keep two columns.'),finish('Use muted blue.'),c=>{
  const text=JSON.stringify(c);assert.match(text,/Only discuss; preserve keyboard access/);assert.doesNotMatch(text,/keep two columns|Use muted blue/);
  assert.match(text,/archivedReply/);assert.ok(text.indexOf('Only discuss')<text.indexOf('Make the layout compact'));
  assert.ok(!text.includes('PRIVATE OTHER WORK'));
  return call('read_work_turn',{source:'input:conversation:work:1:one',kind:'assistant'});
 },c=>{const r=lastResult(c);assert.equal(r.text,'Proposal: keep two columns.');assert.equal(r.historical,true);
  assert.equal(r.receiptId,undefined);return call('read_work_turn',{source:'input:conversation:other:1:other',kind:'assistant'});
 },c=>{assert.match(JSON.stringify(c.messages.at(-1)),/source-unavailable/);return finish('Corrected the proposal only.');
 }]);
 await f.main.run('one','Only discuss; preserve keyboard access.');await f.main.run('two','Make the layout compact.');
 f.main.journal.beginInput('conversation:other:1','other','PRIVATE OTHER WORK');
 await f.main.amend();await f.reopen();await f.reopen();
 assert.equal(f.main.status().continuity.includedTurns,2);
 assert.equal((await f.main.run('three','Change blue to green; keep everything else.')).state,'answered');
 assert.equal(f.faux.state.callCount,5);assert.equal(f.main.status().calls.length,5);
 const count=f.faux.state.callCount;await f.reopen();assert.equal((await f.main.run('three','Change blue to green; keep everything else.')).state,'answered');
 assert.equal(f.faux.state.callCount,count);assert.equal(f.main.receipt('one',1).outcome.message,'Proposal: keep two columns.');
});

test('unfinished accepted requests survive correction but unadmitted inputs do not',async t=>{
 const f=await setup(t,[fauxAssistantMessage(''),c=>{
  const text=JSON.stringify(c);assert.match(text,/No network access/);assert.match(text,/unfinished/);
  assert.ok(!text.includes('REJECTED NEW REQUEST'));return finish();
 }]);
 await f.main.run('one','No network access; draft locally.');
 await assert.rejects(f.main.run('two','REJECTED NEW REQUEST'),/needs-resume/);
 await f.main.amend();await f.reopen();await f.main.run('three','Use a shorter title.');
 assert.equal(f.faux.state.callCount,2);
});

test('oversized carried history enters restricted recovery without silently discarding originals',async t=>{
 let auth=0;const f=await setup(t,[finish(),c=>{
  assert.match(JSON.stringify(c),/history-recovery/);assert.doesNotMatch(JSON.stringify(c),/constraint constraint constraint/);
  return fauxAssistantMessage('Need to recover original requirements.');
 }],{authorize:async()=>{auth++;return {apiKey:'test'};}});
 await f.main.run('one','constraint '.repeat(4800));await f.main.amend();await f.reopen();
 assert.equal((await f.main.run('two','keep constraints')).state,'answered');
 assert.equal(auth,2);assert.equal(f.faux.state.callCount,2);assert.equal(f.main.receipt('one',1).input.message.length,52800);
 assert.equal(f.main.status().historyRecovery.ready,false);
});

test('main handles denied worker and can request user intervention without pretending success',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-worker-cwd-'));
 t.after(()=>{assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-worker-cwd-'));rmSync(dir,{recursive:true,force:true});});
 let sent=0;
 const f=await setup(t,[call('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'bounded'}),c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/not-approved/);return fauxAssistantMessage('Need allowed source');
 }],{workerGrant:{id:'worker',expiresAt:Date.now()+1800000,maxCalls:2,executable:process.execPath,cwd:dir,models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:1000},
 approveWorker:()=>false,runWorker:async()=>{sent++;throw Error('should not run');}});
 assert.equal((await f.main.run('one','delegate')).state,'answered');assert.equal(sent,0);
});

test('a conversation holding calls to the retired per-vendor agent tools still opens and continues with the new tools',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-worker-cwd-'));
 t.after(()=>{assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-worker-cwd-'));rmSync(dir,{recursive:true,force:true});});
 const offered=c=>getCurrentTools(c.messages).map(t=>t.name);
 const f=await setup(t,[call('collect_agy',{requestId:'agy-'+'0'.repeat(64)}),c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/collect_agy/);return finish('old call answered');
 },c=>{assert.ok(offered(c).includes('start_agent'));assert.ok(!offered(c).includes('collect_agy'));
  assert.ok(c.messages.some(m=>JSON.stringify(m).includes('collect_agy')));return finish('continued');}],
 {workerGrant:{id:'worker',expiresAt:Date.now()+1800000,maxCalls:2,executable:process.execPath,cwd:dir,models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:1000},
  approveWorker:()=>true,runWorker:async()=>{throw Error('should not run');}});
 assert.equal((await f.main.run('old-one','Collect the old worker')).message,'old call answered');
 await f.reopen();
 assert.equal((await f.main.run('old-two','continue')).message,'continued');
});

test('main delegates then reviews a returned candidate through a real Durable tool cycle',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-worker-cwd-'));
 t.after(()=>{assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-worker-cwd-'));rmSync(dir,{recursive:true,force:true});});
 let sent=0;
 const f=await setup(t,[call('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'only needed context'}),
  c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:1000}),c=>{
  const r=lastResult(c);assert.equal(r.response,'candidate');return finish('reviewed',[r.requestId]);
 }],{workerGrant:{id:'worker',expiresAt:Date.now()+1800000,maxCalls:2,executable:process.execPath,cwd:dir,models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:1000},
 approveWorker:()=>true,runWorker:async input=>{sent++;assert.match(input.prompt,/Mira sub policy/);assert.ok(input.prompt.endsWith('Delegated task:\nonly needed context'));
  assert.ok(!input.prompt.includes('[memory-steward]'));return {state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',response:'candidate',numTurns:1,wallMs:1,stdout:'',stderr:'',exitCode:0};}});
 assert.equal((await f.main.run('one','delegate')).message,'reviewed');assert.equal(sent,1);
 const status=f.main.status();assert.equal(status.workers[0].progress.cursor,0);
 assert.equal(status.resources.workers.agy.capabilities.persistent,false);
 assert.equal(status.resources.workers.agy.capabilities.candidateWorkspace,false);
});

for(const mode of ['write_files','edit_files'])test(`main reads, ${mode}, tests and writes a real file before delivery`,async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-main-project-')),original='export const answer=0;\r\n// preserve line endings\r\n',expected=original.replace('answer=0','answer=42');
 writeFileSync(join(root,'answer.mjs'),original);
 writeFileSync(join(root,'check.mjs'),'import assert from "node:assert/strict";import {answer} from "./answer.mjs";assert.equal(answer,42);');
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-project-'));rmSync(root,{recursive:true,force:true});});
 const f=await setup(t,[call('read_files',{paths:['answer.mjs']}),c=>{assert.equal(lastResult(c).files[0].text,original);
  return call(mode,mode==='edit_files'?{edits:[{path:'answer.mjs',find:'answer=0;\r\n// preserve',replace:'answer=42;\r\n// preserve'}]}:{files:[{path:'answer.mjs',content:expected}]});},
 c=>{assert.deepEqual(lastResult(c).written,['answer.mjs']);assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),expected);return finish('verified');},
 c=>{const text=JSON.stringify(c);assert.ok(!text.includes('export const answer=42;'));return finish('No second write needed.');}],
 {workspace:{root,files:['answer.mjs','check.mjs'],writablePaths:['answer.mjs'],execution:'trusted-local',checks:[{id:'check',description:'Answer is 42',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]}});
 assert.equal((await f.main.run('code','fix answer')).message,'verified');assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),expected);
 await f.reopen();assert.equal((await f.main.run('code','fix answer')).message,'verified');assert.equal(f.faux.state.callCount,3);
 await f.main.amend();await f.reopen();await f.main.run('inspect','Just explain the completed change.');
 assert.equal(f.faux.state.callCount,4);assert.equal(f.main.journal.entries('workspace-write:work:').length,1);
 assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),expected);
});

test('quota-only renewal continues after a written file without an ID in the request or repeated effects',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-main-closeout-'));writeFileSync(join(root,'answer.mjs'),'export const answer=0;');
 writeFileSync(join(root,'check.mjs'),'import assert from "node:assert/strict";import {answer} from "./answer.mjs";assert.equal(answer,42);');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const f=await setup(t,[call('read_files',{paths:['answer.mjs']}),c=>call('write_files',{files:[{path:'answer.mjs',content:'export const answer=42;'}]}),
  c=>call('read_files',{paths:['answer.mjs']}),c=>{const r=lastResult(c);assert.equal(r.files[0].text,'export const answer=42;');
   return finish('Reviewed existing answer');}],{
  grant:{id:'before-quota',provider:'faux',model:'faux-1',expiresAt:Date.now()+1800000,maxCalls:2},
  workspace:{root,files:['answer.mjs','check.mjs'],writablePaths:['answer.mjs'],execution:'trusted-local',checks:[{id:'check',description:'answer 42',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]}});
 assert.equal((await f.main.run('first','fix answer')).state,'blocked');assert.equal(f.faux.state.callCount,2);
 assert.equal(f.main.receipt('first').outcome,undefined);
 const writes=f.main.journal.entries('workspace-write:work:');assert.equal(writes.length,1);
 await f.main.amend('quota-only-renewal');await f.main.close();
 const config={directory:f.dir,workId:'work',sources:f.options.sources,workspace:f.options.workspace,grant:f.options.grant};
 const successor={...config,grant:{...config.grant,id:'after-quota',maxCalls:2}};
 const oldPath=join(f.dir,'host.json'),nextPath=join(f.dir,'renewed.json');writeFileSync(oldPath,JSON.stringify(config));writeFileSync(nextPath,JSON.stringify(successor));
 f.options.grant=successor.grant;await f.reopen();
 const result=await f.main.run('closeout','Continue the accepted task, review and deliver the existing result.');
 assert.equal(result.state,'answered');assert.equal(result.message,'Reviewed existing answer');assert.equal(f.faux.state.callCount,4);
 assert.deepEqual(f.main.journal.entries('workspace-write:work:'),writes);
 assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),'export const answer=42;');
 assert.equal((await f.main.run('closeout','Continue the accepted task, review and deliver the existing result.')).state,'answered');assert.equal(f.faux.state.callCount,4);
});

test('completed worker candidates survive revision with paginated provenance, without old delivery authority or cross-work disclosure',async t=>{
 let sent=0,id,receipt;
 const runWorker=async()=>{sent++;return {state:'completed',response:'candidate red',numTurns:1,wallMs:1,stdout:'',stderr:'',exitCode:0};};
 const f=await setup(t,[call('start_agent',{agent:'gemini',model:'gemini-3.8-flash-medium',brief:'old task'}),
  c=>{id=lastResult(c).requestId;return call('collect_agent',{requestId:id,waitMs:1000});},()=>finish('first',[id]),
  call('list_worker_results',{}),c=>{const r=lastResult(c);assert.equal(r.items.length,1);assert.equal(r.items[0].historical,true);
   assert.equal(r.items[0].requestId,id);assert.ok(!JSON.stringify(r).includes('candidate red'));return call('read_worker_result',{requestId:id,maxChars:10});},
  c=>{const r=lastResult(c);assert.equal(r.text,'candidate ');assert.equal(r.nextOffset,10);assert.equal(r.receiptId,undefined);assert.equal(r.responseHash,undefined);assert.equal(r.historical,true);
   assert.ok(!JSON.stringify(r).includes('history'));return call('read_worker_result',{requestId:id,offset:r.nextOffset});},
  c=>{const r=lastResult(c);assert.equal(r.text,'red');assert.equal(r.nextOffset,null);receipt=r.receiptId;return finish('Reviewed original candidate, not a checked publication',[receipt]);},
  call('list_worker_results',{}),c=>{assert.equal(lastResult(c).total,0);return call('read_worker_result',{requestId:id});},
  c=>{assert.match(JSON.stringify(c.messages.at(-1)),/worker-result-outside-work/);return finish('No access');}],{
  isolatedConversationStorage:true,grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+1800000,maxCalls:16},
  workerGrant:{id:'worker',expiresAt:Date.now()+1800000,maxCalls:2,executable:process.execPath,cwd:tmpdir(),models:{'gemini-3.8-flash-medium':'gemini'},timeoutMs:3000},approveWorker:()=>true,runWorker});
 await f.main.run('one','original');await f.main.amend();await f.reopen();
 const r=await f.main.run('two','review prior candidate');assert.equal(r.state,'answered');assert.equal(sent,1);
 const usage=f.main.usage();await f.reopen();await f.main.run('two','review prior candidate');assert.deepEqual(f.main.usage(),usage);assert.equal(sent,1);
 f.options.workId='foreign';await f.reopen();assert.equal((await f.main.run('foreign','inspect')).state,'answered');assert.equal(sent,1);
});

test('new amended Main reuses an old written file after a read-only review and exact reopen replay',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-amended-receipt-'));writeFileSync(join(root,'answer.mjs'),'export const answer=0;');
 writeFileSync(join(root,'check.mjs'),'import assert from "node:assert/strict";import {answer} from "./answer.mjs";assert.equal(answer,42);');
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-amended-receipt-'));rmSync(root,{recursive:true,force:true});});
 const f=await setup(t,[
  call('read_files',{paths:['answer.mjs']}),c=>call('edit_files',{edits:[{path:'answer.mjs',find:'answer=0',replace:'answer=42'}]}),
  c=>{assert.deepEqual(lastResult(c).written,['answer.mjs']);return finish('original');},
  call('read_files',{paths:['answer.mjs']}),c=>{assert.equal(lastResult(c).files[0].text,'export const answer=42;');return finish('reviewed existing output');}
 ],{workspace:{root,files:['answer.mjs','check.mjs'],writablePaths:['answer.mjs'],execution:'trusted-local',
  checks:[{id:'check',description:'Answer 42',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]}});
 await f.main.run('original','Fix the answer and deliver it.');
 const effects=f.main.journal.entries('workspace-write:work:');assert.equal(effects.length,1);
 await f.main.amend();await f.reopen();const outcome=await f.main.run('correction','Do not modify or rewrite. Review and deliver existing verified output.');
 assert.deepEqual(outcome,{state:'answered',message:'reviewed existing output'});
 assert.deepEqual(f.main.journal.entries('workspace-write:work:'),effects);
 const calls=f.main.journal.calls().length;await f.reopen();assert.deepEqual(await f.main.run('correction','Do not modify or rewrite. Review and deliver existing verified output.'),outcome);
 assert.equal(f.main.journal.calls().length,calls);assert.equal(f.faux.state.callCount,5);
 assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),'export const answer=42;');
});

test('local-openai settled transport errors auto-reconcile and stay continuable while cloud unconfirmed still blocks',async t=>{
 const localDir=mkdtempSync(join(tmpdir(),'mira-local-reconcile-'));
 t.after(()=>rmSync(localDir,{recursive:true,force:true}));
 const localFaux=fauxProvider({provider:'local-openai',api:'local-reconcile-test',tokensPerSecond:0});
 localFaux.setResponses([
  fauxAssistantMessage('',{stopReason:'error',errorMessage:'local-main-usage-unconfirmed: read ECONNRESET'}),
  finish('recovered after disconnect')
 ]);
 const localModels=createModels();localModels.setProvider(localFaux.provider);
 const localOptions={
  directory:localDir,workId:'work',models:localModels,authorize:async()=>({apiKey:'local'}),
  grant:{id:'local-test',provider:'local-openai',model:'faux-1',expiresAt:Date.now()+1800000,maxCalls:8},
  sources:[]
 };
 let localMain=await openMain(localOptions);
 try{
  const first=await localMain.run('one','hello');
  assert.equal(first.state,'blocked');
  assert.equal(first.recovery?.reason,'not-delivered');
  assert.equal(first.recovery?.safeToContinue,true);
  assert.equal(localMain.journal.unresolvedCalls('work').length,0);
  const calls=localMain.journal.calls();
  assert.equal(calls.length,1);
  assert.equal(calls[0].state,'reconciled-sent-unknown');
  assert.equal(localMain.journal.recoveryDecisions().length,1);
  const phase=localMain.continuationPhase('two',localMain.binding.revision,'continue');
  const refresh=localMain.planInputRefresh(phase);
  assert.ok(refresh,'stopped turn should plan a clean continuation refresh without reconciliation block');
  await localMain.amend(refresh.transitionId);
  await localMain.close();
  localMain=await openMain(localOptions);
  const second=await localMain.run('two','continue');
  assert.deepEqual(second,{state:'answered',message:'recovered after disconnect'});
 }finally{await localMain.close();}

 // Cloud/non-local providers keep the strict reconciliation-required lock.
 const cloud=await setup(t,[fauxAssistantMessage('',{stopReason:'error',errorMessage:'socket hang up'})]);
 const stopped=await cloud.main.run('cloud-one','hello');
 assert.equal(stopped.state,'blocked');
 assert.equal(stopped.recovery?.reason,'reconciliation-required');
 assert.equal(stopped.recovery?.safeToContinue,false);
 assert.equal(cloud.main.journal.unresolvedCalls('work').length,1);
 assert.throws(()=>cloud.main.planInputRefresh(cloud.main.continuationPhase('cloud-two',cloud.main.binding.revision,'next')),/continuation-needs-reconciliation/);
 await assert.rejects(cloud.main.run('cloud-two','next'),/main-prior-request-needs-resume/);
 assert.equal(cloud.faux.state.callCount,1);
});

test('workUsage includes discussion / advisor worker usage alongside main usage',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-discuss-usage-'));
 const wsRoot=join(root,'ws'),agyDir=join(root,'agy');
 const {mkdirSync}=await import('node:fs');
 mkdirSync(wsRoot);writeFileSync(join(wsRoot,'a.ts'),'export const a=0;\n');
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const makeAgyReply=cwd=>[
  JSON.stringify({event:'init',init:{model:'claude-sonnet-5-5-high',permission_mode:'request-review',cwd}}),
  JSON.stringify({event:'step_update',step_update:{step_type:'agent_response'}}),
  JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:'00000000-0000-4000-8000-000000000001',model:'claude-sonnet-5-5-high',num_turns:1,
   response:JSON.stringify({text:'Use SQLite WAL.'}),
   usage:{input_tokens:20,output_tokens:30,thinking_tokens:0,cache_read_tokens:0,cache_write_tokens:450,total_tokens:500}}})
 ].join('\n')+'\n';
 const f=await setup(t,[
  call('ask_advisor',{question:'WAL or rollback?',why:'concurrent readers'}),
  c=>finish('Use WAL: '+lastResult(c).answer)
 ],{
  workspace:{root:wsRoot,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
   checks:[{id:'unit',description:'ok',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]},
  agentRoutes:[{
   route:'agy-claude-discuss',kind:'agy',executable:process.execPath,stateDir:agyDir,
   grant:{id:'disc-usage',expiresAt:Date.now()+60000,maxCalls:2,timeoutMs:5000,cwd:wsRoot,models:{'claude-sonnet-5-5-high':'agy-claude'}}
  }],
  conversationModes:()=>({privacy:false,discussion:true}),
  approveAgent:()=>true,
  executeAgy:async input=>({stopped:false,exitCode:0,stderr:'',stdout:makeAgyReply(input.cwd)})
 });
 const res=await f.main.run('adv','Recommend journal mode');
 assert.equal(res.state,'answered');
 const usage=f.main.usage();
 const disc=usage.groups.find(g=>g.route==='agy-claude-discuss');
 assert.ok(disc,'discussion worker group must be present in workUsage');
 assert.equal(disc.tokenUsage.total.knownTotal,500);
});
