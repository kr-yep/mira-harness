import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {runInNewContext} from 'node:vm';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createModels, fauxProvider, fauxAssistantMessage, fauxToolCall} from '@earendil-works/pi-ai';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {DocumentRunner, defaultDocumentLimits} from '../src/runtime/documents/document-runner.ts';
import {DocumentTools} from '../src/runtime/documents/document-tools.ts';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';
import {loopLine} from '../src/runtime/main/checked-session.ts';
import {MainJournal, digest} from '../src/runtime/main/main-journal.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {mainInstructions} from '../src/runtime/main/main-tool-protocol.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {LocalMcpClient} from '../src/runtime/mcp/mcp-client.ts';
import {OpenRouterBudget} from '../src/runtime/usage/openrouter-budget.ts';
import {ProviderUsageMonitor} from '../src/runtime/usage/provider-usage-monitor.ts';
import {queryClaudeCliUsage} from '../src/usage/claude-cli-usage.mjs';

const windows={skip:process.platform!=='win32'&&'requires Windows filesystem semantics'};
const binding={workId:'work',revision:1};
const workerModel='gemini-3.8-flash-medium';
const workerGrant=()=>({id:'worker',expiresAt:Date.now()+60000,maxCalls:8,timeoutMs:3000,models:{[workerModel]:'google'}});
const sha=value=>createHash('sha256').update(value).digest('hex');
const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const result=context=>JSON.parse(context.messages.filter(message=>message.role==='toolResult').at(-1).content[0].text);
const turnResult={wallMs:1,stdout:'',stderr:'',exitCode:null};
const check={id:'check',description:'Read staged file',executable:process.execPath,args:[],timeoutMs:1000};
const passingCheck={state:'passed',...turnResult,exitCode:0};

function scratch(t){
  const root=mkdtempSync(resolve('.wave1-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}

function mainOptions(directory,workId='work',provider='faux'){
  const faux=fauxProvider({provider,api:'wave1-fixture',tokensPerSecond:Infinity}),models=createModels();
  models.setProvider(faux.provider);
  return {faux,options:{directory,workId,models,sources:[],authorize:async()=>({apiKey:'test'}),
    grant:{id:'main',provider,model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12}}};
}

function child(){
  return Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
    exitCode:null,killed:false,kill(){this.killed=true;queueMicrotask(()=>this.emit('exit',null,'SIGTERM'));return true;}});
}

function mockSpawn(t,spawn){
  const mock=t.mock.method(childProcess,'spawn',spawn);
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();});
}

test('workspace read, check copy, output history and backup restore share Windows path keys',windows,async t=>{
  const dir=scratch(t),root=join(dir,'workspace');
  mkdirSync(join(root,'Docs'),{recursive:true});writeFileSync(join(root,'Docs','Note.md'),'original');
  const authority=new WorkAuthority(':memory:'),journal=new MainJournal(':memory:',mainOptions(dir).options.grant);
  authority.create(binding.workId);
  try{
    const copies=[];
    const files=new WorkspaceFiles(authority,journal,binding,{root,execution:'trusted-local',files:['Docs/Note.md'],
      writablePaths:['Docs/Note.md'],checks:[{...check,sourceFiles:['Docs/Note.md']}]},dir,async(_profile,copy)=>{
      copies.push([readdirSync(join(copy,'docs')).length,readFileSync(join(copy,'docs','note.md'),'utf8')]);
      return passingCheck;
    });
    files.readFiles(['Docs/Note.md']);
    await files.write([{path:'docs/note.md',bytes:Buffer.from('first')}],'read',{drafter:'main'});
    await files.write([{path:'DOCS/NOTE.MD',bytes:Buffer.from('second')}],'read',{drafter:'main'});
    assert.deepEqual(copies,[[1,'first'],[1,'second']]);
    const [latest,...duplicates]=files.outputFiles();
    assert.equal(latest.path,'DOCS/NOTE.MD');assert.deepEqual(duplicates,[]);
    files.restoreBackup(latest.publicationId,'Docs/Note.md');
    assert.equal(readFileSync(join(root,'Docs','Note.md'),'utf8'),'first');
  }finally{journal.close();authority.close();}
});

test('Main reads a configured regular source with different Windows casing',windows,async t=>{
  const root=scratch(t),{faux,options}=mainOptions(root),source=join(root,'Evidence.txt');
  writeFileSync(source,'SOURCE_CASE_CANARY');
  options.sources=[{id:'source',description:'Source',path:join(root,'evidence.txt')}];
  let text;
  faux.setResponses([tool('read_context',{id:'source'}),context=>{
    text=JSON.stringify(context.messages);return fauxAssistantMessage('Read source.');
  }]);
  const main=await openMain(options);
  try{await main.run('read-source','Read the source.');assert.match(text,/SOURCE_CASE_CANARY/);}
  finally{await main.close();}
});

test('nested candidate base hashes survive Windows separators for completed and partial results',windows,async t=>{
  const root=scratch(t),cwd=join(root,'workspace'),authority=new WorkAuthority(':memory:');
  authority.create(binding.workId);mkdirSync(join(cwd,'nested'),{recursive:true});
  writeFileSync(join(cwd,'nested','base.md'),'base');
  let turns=0;
  const worker=new AgyWorker(':memory:',authority,{...workerGrant(),executable:process.execPath,cwd,persistent:true,
    candidateWorkspace:{root:join(root,'candidate'),sources:['nested/base.md']}},()=>true,undefined,Date.now,{
    createSession:()=>({available:true,onEvent(){},onFault(){},close:async()=>({state:'stopped'}),
      turn:async()=>++turns===1?{...turnResult,state:'completed',response:'done',
        conversationId:'01234567-89ab-cdef-0123-456789abcdef',numTurns:1}:{...turnResult,state:'unconfirmed'}})
  });
  const attempt={binding,model:workerModel,prompt:'Read nested source.'};
  try{
    await worker.dispatch({...attempt,id:'first'});
    assert.deepEqual(worker.changedFiles('first',binding),[]);
    assert.equal(worker.candidateFile('first',binding,'nested\\base.md').beforeHash,sha('base'));
    await worker.dispatch({...attempt,id:'partial',previousRequestId:'first'});
    assert.equal(worker.partialCandidateFile('partial',binding,'nested\\base.md').beforeHash,sha('base'));
  }finally{await worker.shutdown();authority.close();}
});

test('persistent worker cancellation closes an aborted first or follow-up turn',async t=>{
  const root=scratch(t),authority=new WorkAuthority(':memory:'),conversationId='01234567-89ab-cdef-0123-456789abcdef';
  authority.create(binding.workId);
  const closed=[],file=join(root,'workers.sqlite');
  const worker=new AgyWorker(file,authority,{...workerGrant(),maxConcurrent:2,maxPerPool:{google:2},
    executable:process.execPath,cwd:root,persistent:true},()=>true,undefined,Date.now,{
    createSession:()=>({available:true,onEvent(){},onFault(){},close:async()=>{closed.push(true);return {state:'stopped'};},
      turn:async({prompt,signal})=>prompt==='parent'?{...turnResult,state:'completed',response:'ready',conversationId,numTurns:1}:
        new Promise(done=>signal.addEventListener('abort',()=>done({...turnResult,state:'unconfirmed'}),{once:true}))})
  });
  const attempt={binding,model:workerModel};
  try{
    await worker.dispatch({...attempt,id:'parent',prompt:'parent'});
    worker.launch({...attempt,id:'follow-up',prompt:'waiting',previousRequestId:'parent'});
    await worker.cancel('follow-up',binding);
    assert.equal(closed.length,1);
    const db=new DatabaseSync(file+'.sessions.sqlite',{readOnly:true});
    try{assert.equal(db.prepare('SELECT conversationId FROM stopped_sessions').get().conversationId,conversationId);}
    finally{db.close();}
    await worker.shutdown();
  }finally{await worker.shutdown();authority.close();}
  const firstAuthority=new WorkAuthority(':memory:');firstAuthority.create(binding.workId);
  const firstFile=join(root,'first.sqlite');
  const first=new AgyWorker(firstFile,firstAuthority,{...workerGrant(),executable:process.execPath,cwd:root,persistent:true},
    ()=>true,undefined,Date.now,{createSession:()=>({available:true,nativeConversationId:conversationId,onEvent(){},onFault(){},
      close:async()=>{closed.push(true);return {state:'stopped'};},
      turn:async({signal})=>new Promise(done=>signal.addEventListener('abort',()=>done({...turnResult,state:'unconfirmed'}),{once:true}))})});
  try{
    first.launch({...attempt,id:'first',prompt:'waiting'});await first.cancel('first',binding);
    assert.equal(closed.length,2);
    const db=new DatabaseSync(firstFile+'.sessions.sqlite',{readOnly:true});
    try{assert.equal(db.prepare('SELECT conversationId FROM stopped_sessions').get().conversationId,conversationId);}
    finally{db.close();}
  }
  finally{await first.shutdown();firstAuthority.close();}
});

test('write approval is keyed to the reviewed task, while rejection still follows the content',async t=>{
  const dir=scratch(t),root=join(dir,'workspace'),{faux,options}=mainOptions(join(dir,'state'),'work','anthropic');
  mkdirSync(root);
  const reviewer='openai-codex/gpt-6.1-sol:high',content='candidate',paths=['same.md','different.md','rejected.md'];
  options.workspace={root,files:paths,writablePaths:paths,checks:[check],execution:'trusted-local'};
  options.checkRunner=async()=>passingCheck;
  options.reviewPolicy={allPublications:true};
  options.quotaReserve={maxUsedPercent:80,assert:async()=>{},assertCached(){}};
  options.agentRoutes=[{route:'pi-review',kind:'pi',executable:process.execPath,stateDir:join(dir,'agent'),
    grant:{...workerGrant(),cwd:root,models:{[reviewer]:'openai'}}}];
  options.approveAgent=()=>false;
  const task='Publish this task.',reviews=[];
  faux.setResponses(paths.map((path,i)=>i===0?tool('write_files',{files:[{path,content}]}):context=>{
    reviews.push(result(context).review);return tool('write_files',{files:[{path,content}]});
  }).concat(context=>{reviews.push(result(context).review);return fauxAssistantMessage('Done.');}));
  const main=await openMain(options);
  try{
    for(const [i,path] of paths.entries())main.journal.put('agent-publication-review:work:prior:receipt:'+i,{
      binding,requestId:'old-'+i,state:i===2?'changes-requested':'approved',route:'pi-review',model:reviewer,
      files:{[path]:sha(content)},taskHash:digest({currentRequest:i===0?task:'Earlier task.'})});
    await main.run('write',task);
    assert.equal(reviews[0].alreadyReviewed,'old-0');
    assert.equal(reviews[1].state,'unavailable');assert.equal(existsSync(join(root,'different.md')),false);
    assert.equal(reviews[2].alreadyReviewed,'old-2');
  }finally{await main.close();}
});

test('withdrawal evicts Main when the durable revision rotates before a failure',async t=>{
  const root=scratch(t),{options}=mainOptions(root),policy={maxBytes:65536,allowedExtensions:['.md']};
  let opened=0,closed=0;
  const service=new MainService({inboxFile:join(root,'service.sqlite'),inputFiles:{directory:root,policy},
    openWork:async(workId,input)=>{
      const main=await openMain({...options,workId,...input});opened++;
      if(opened===1){
        const withdraw=main.withdrawInputSource,close=main.close;
        main.withdrawInputSource=async args=>{await withdraw(args);throw Error('withdraw-after-rotation');};
        main.close=async()=>{await close();closed++;};
      }
      return main;
    }});
  try{
    service.inbox.registerConversation('chat','work');service.inbox.pauseWork('work');
    const upload=await service.uploadFile('chat','source',{name:'source.md',dataBase64:Buffer.from('source').toString('base64')});
    await service.submit('chat','request','work','Read source.',1,[{uploadId:upload.uploadId,sha256:upload.sha256}]);
    const abort=new AbortController();
    const aborted=new Promise(done=>abort.signal.addEventListener('abort',done,{once:true}));
    let release;
    const draining=new Promise(done=>{release=done;});
    service.jobs.set('draining',{workId:'work',abort,promise:draining});
    const withdrawal=assert.rejects(service.withdrawFile('chat',upload.uploadId,2,'withdraw-one'),/withdraw-after-rotation/);
    await aborted;
    await new Promise(done=>setImmediate(done));
    try{assert.equal(closed,0);}
    finally{release();await withdrawal;service.jobs.delete('draining');}
    assert.equal(closed,1);assert.equal(service.inbox.fileWithdrawal('withdraw-one').state,'pending');
    assert.equal((await service.status('work')).main.binding.revision,2);assert.equal(opened,2);
  }finally{await service.close();}
});

test('amendment checks destination locks before pausing and evicts only rotated handles on failure',async t=>{
  const root=scratch(t),opened=new Map(),closed=[],blocker=new Promise(()=>{});
  const configs=new Map(['work','destination'].map(id=>[id,mainOptions(join(root,id),id).options]));
  const service=new MainService({inboxFile:join(root,'service.sqlite'),openWork:async id=>{
    const main=await openMain(configs.get(id));opened.set(id,main);
    const close=main.close;main.close=async()=>{await close();closed.push(id);};return main;
  }});
  const destinations=t.mock.method(service.inbox,'activeRouteWorks',id=>id==='work'?['destination']:[]);
  try{
    service.transitions.set('destination',blocker);
    await assert.rejects(service.amend('work',1),/work-transition-in-progress/);
    assert.equal(service.inbox.isPaused('work'),false);assert.equal(service.inbox.isPaused('destination'),false);
    service.transitions.delete('destination');
    const main=opened.get('work');
    const amend=main.amend;
    main.amend=async()=>{throw Error('source-amend-before-rotation');};
    await assert.rejects(service.amend('work',1),/source-amend-before-rotation/);
    assert.deepEqual(closed,['destination']);
    assert.equal(service.inbox.isPaused('work'),false);assert.equal(service.inbox.isPaused('destination'),true);
    assert.equal((await service.status('destination')).main.binding.revision,2);
    main.amend=async()=>{await amend();throw Error('source-amend-after-rotation');};
    await assert.rejects(service.amend('work',1),/source-amend-after-rotation/);
    assert.equal(service.inbox.isPaused('work'),true);
    assert.equal((await service.status('work')).main.binding.revision,2);
    const abort=new AbortController();
    const joining=new Promise((_,reject)=>abort.signal.addEventListener('abort',()=>reject(Error('join failed')),{once:true}));
    service.jobs.set('failed-join',{workId:'work',abort,promise:joining});
    await assert.rejects(service.amend('work',2),/join failed/);
    service.jobs.delete('failed-join');
    assert.equal(service.inbox.isPaused('work'),true);
    assert.equal((await service.status('work')).main.binding.revision,3);
    assert.equal((await service.status('destination')).main.binding.revision,4);
  }finally{service.transitions.delete('destination');destinations.mock.restore();await service.close();}
});

test('worker reconciliation resolves a failed OpenRouter intent and its worker row without another POST',async t=>{
  const root=scratch(t),{faux,options}=mainOptions(root),now=Date.now(),limit=1_000_000;
  const route={modelId:'test/model',upstream:'test',maxOutputTokens:100,maxRequestMicros:10000};
  const budget=new OpenRouterBudget(join(root,'openrouter-budget.sqlite'),limit);
  try{budget.confirmOpening({period:new Date(now).toISOString().slice(0,7),scope:'account',openingSpentMicros:0,evidence:'known-opening'});}
  finally{budget.close();}
  let id,posts=0;
  options.openRouterBudget={monthlyLimitMicros:limit};
  options.openRouterWorker={grant:{...workerGrant(),routes:{chosen:route}},options:{
    approvePacket:()=>true,authorize:async()=>({apiKey:'fixture',creditsOnly:true}),
    observeEndpoint:async()=>({...route,canonicalId:route.modelId,upstreamName:'Test',contextWindow:1000,
      observedAt:now,pricing:{prompt:'0.000001',completion:'0.000002'},supportedParameters:['max_tokens']}),
    fetchImpl:async url=>{
      if(url.endsWith('/key'))return Response.json({data:{limit_remaining:10}});
      if(url.endsWith('/credits'))return Response.json({data:{total_credits:10,total_usage:0}});
      assert.match(url,/\/chat\/completions$/);posts++;throw Error('fixture network failure');
    }
  }};
  faux.setResponses([tool('start_openrouter',{route:'chosen',brief:'Review public material.'}),context=>{
    id=result(context).requestId;return tool('collect_openrouter',{requestId:id,waitMs:3000});
  },context=>{assert.equal(result(context).state,'unconfirmed');return fauxAssistantMessage('Unknown outcome.');}]);
  const main=await openMain(options);
  try{
    await main.run('router','Review public material.');
    assert.equal(posts,1,JSON.stringify(main.status().workers));assert.deepEqual(main.authority.unresolvedRequests('work'),[id]);
    assert.throws(()=>main.assertContinuationSafe(),/continuation-needs-reconciliation/);
    const decision={outcome:'sent-unknown',evidence:'Executor stopped with no reply.',executionStopped:true};
    assert.throws(()=>main.reconcile('worker',{...decision,evidence:'x'.repeat(201)},id),/invalid-recovery-decision/);
    main.reconcile('worker',decision);
    assert.deepEqual({...main.authority.requestDecision(id)},{outcome:'not-completed',evidence:decision.evidence});
    assert.equal(main.status().workers.find(row=>row.id===id).state,'reconciled-sent-unknown');
    main.assertContinuationSafe();assert.equal(posts,1);
    main.authority.recordIntent('or-authority-only','fingerprint',binding);
    main.reconcile('worker',{outcome:'completed',executionStopped:true,evidence:'Verified independent receipt.',receipt:{}},'or-authority-only');
    assert.equal(main.authority.requestDecision('or-authority-only').outcome,'completed');
  }finally{await main.close();}
});

test('MCP connect coalesces discovery, clears failed or aborted handshakes and reconnects',async t=>{
  const children=[];
  let mode='reject';
  mockSpawn(t,()=>{
    const proc=child(),failure=mode;
    children.push(proc);
    proc.stdin.on('data',chunk=>{
      const msg=JSON.parse(String(chunk));
      if(msg.id===undefined||failure==='hang')return;
      const reply=msg.method==='initialize'?{result:{}}:failure==='reject'?{error:{code:-1,message:'list failed'}}:
        {result:{tools:[{name:'found'}]}};
      queueMicrotask(()=>proc.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,...reply})+'\n'));
    });
    return proc;
  });
  const client=new LocalMcpClient({id:'mock',command:process.execPath});
  try{
    const failed=await Promise.allSettled([client.connect(),client.connect()]);
    assert.deepEqual(failed.map(item=>item.status),['rejected','rejected']);assert.equal(children.length,1);
    assert.equal(children[0].killed,true);assert.deepEqual(client.tools,[]);
    mode='hang';
    const abort=new AbortController(),aborted=client.connect(abort.signal);abort.abort();
    await assert.rejects(aborted,/mcp-aborted/);assert.equal(children.length,2);
    assert.equal(children[1].killed,true);
    mode='ok';
    const connected=await Promise.all([client.connect(),client.connect()]);
    assert.deepEqual(connected.map(tools=>tools.map(tool=>tool.name)),[['found'],['found']]);
    assert.equal(children.length,3);
  }finally{await client.close();}
});

test('document runner retries synchronous spawn failure and keeps the first asynchronous error receipt',windows,async t=>{
  const root=scratch(t),proc=child(),live=new Map();
  let attempts=0;
  mockSpawn(t,()=>{if(++attempts===1)throw Error('sync spawn failure');return proc;});
  const runner=new DocumentRunner({directory:root,python:process.execPath,converter:process.execPath,hub:root,
    limits:{...defaultDocumentLimits,wallSeconds:2},maxLogBytes:1024,stopGraceMs:100,maxPathChars:1024},live);
  const job={workId:'work',rootRequestId:'request',uploadId:'upload',sourceSha256:sha('fixture'),pages:[1],attempt:1,
    read:()=>({name:'source.pdf',bytes:Buffer.from('fixture')})};
  const id=runner.idFor(job.workId,job.uploadId,job.sourceSha256,job.pages,job.attempt),dir=runner.directoryOf(id);
  try{
    assert.throws(()=>runner.start(job),/sync spawn failure/);
    assert.equal(runner.info(id),undefined);assert.deepEqual(readdirSync(dir),[]);
    assert.deepEqual(runner.start(job),{id,state:'running'});
    const done=runner.wait(id);
    proc.emit('error',Error('async spawn failure'));
    assert.equal(await done,'failed');assert.equal(live.size,0);
    proc.emit('close',-1,null);
    assert.deepEqual(readJson(join(dir,'outer-result.json')),{error:'async spawn failure'});
  }finally{await runner.close();}
});

for(const lateResult of ['reject','resolve'])test('closing a quota refresh preserves saved latest when collector '+lateResult+'s',async t=>{
  const file=join(scratch(t),'quota.json');
  let now=100000,calls=0;
  const packet=()=>({openai:{schema:'mira-provider-usage-v1',route:'pi-openai',state:'observed',
    observedAt:new Date(now).toISOString(),windows:[],inferenceCalls:0}});
  const monitor=new ProviderUsageMonitor(file,signal=>++calls===1?Promise.resolve(packet()):new Promise((done,reject)=>{
    signal.addEventListener('abort',()=>lateResult==='resolve'?done({}):reject(Error('aborted')),{once:true});
  }),{minRefreshMs:0,maxAgeMs:1000},()=>now);
  await monitor.refresh();
  const before=readJson(file).latest;
  assert.equal(before.openai.state,'observed');
  now++;
  const pending=monitor.refresh();
  await monitor.close();
  assert.equal((await pending).state,'interrupted');
  assert.deepEqual(readJson(file).latest,before);
  assert.equal(readJson(file).interrupted,true);
});

test('a stopped cost-limit subscription result replays without another execution',async()=>{
  const authority=new WorkAuthority(':memory:');authority.create(binding.workId);
  let runs=0;
  const worker=new SubscriptionWorker(':memory:',authority,workerGrant(),()=>true,async()=>{
    runs++;return {...turnResult,state:'unconfirmed',reason:'cost-limit',localExecution:{state:'stopped'}};
  });
  const attempt={id:'bounded',binding,model:workerModel,prompt:'Candidate task.'};
  try{
    const first=await worker.dispatch(attempt);
    assert.equal(first.state,'failed');assert.deepEqual(await worker.dispatch(attempt),first);assert.equal(runs,1);
    await assert.rejects(worker.dispatch({...attempt,prompt:'Different task.'}),/agy-request-conflict/);
  }finally{await worker.shutdown();authority.close();}
});

test('Claude CLI usage accepts valid answer despite pipe errors during termination',async()=>{
  const proc=child(),answer={rate_limits_available:true};
  proc.stdin.on('data',data=>{
    const request=JSON.parse(String(data));
    proc.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'success',request_id:request.request_id,
      response:request.request_id==='usage-read'?answer:{}}})+'\n');
  });
  const observed=await queryClaudeCliUsage({executable:process.execPath,spawnProcess:()=>proc,terminateProcess:()=>{
    for(const pipe of [proc.stdin,proc.stdout,proc.stderr])pipe.emit('error',Object.assign(Error('broken pipe'),{code:'EPIPE'}));
    proc.emit('close',0);
  }});
  assert.deepEqual(observed,answer);
});

test('document runtime rejects null and tools that resolve into a workspace',async t=>{
  const root=scratch(t),path=join(root,'host.json'),workspace=join(root,'project');
  mkdirSync(workspace);writeFileSync(join(workspace,'tool.py'),'fixture');
  const config={directory:'state',workId:'work',piCli:'fixture.mjs',
    grant:{...mainOptions(root).options.grant,provider:'openai-codex',model:'gpt-6-sol'},
    projects:[{id:'docs',title:'Docs',sources:[],documents:true,workspace:{root:'project',checks:[]}}],
    inputFiles:{format:'utf8-text',maxBytes:1024,allowedExtensions:['.md']},documentInput:{maxBytes:1024},providerUsage:false};
  writeFileSync(path,JSON.stringify({...config,documentRuntime:null}));
  await assert.rejects(loadMainHost(path),{message:'invalid-document-host-runtime'});
  for(const tool of [{python:'project/tool.py'},{converter:'project/tool.py'},
    {toolchain:{files:[{role:'python-launcher',path:'project/tool.py'}]}}]){
    writeFileSync(path,JSON.stringify({...config,documentRuntime:{directory:'documents',...tool}}));
    await assert.rejects(loadMainHost(path),{message:'document-tool-must-be-outside-workspace'});
  }
  symlinkSync(workspace,join(root,'alias'),process.platform==='win32'?'junction':'dir');
  writeFileSync(path,JSON.stringify({...config,documentRuntime:{directory:'documents',converter:'alias/future.py'}}));
  await assert.rejects(loadMainHost(path),{message:'document-tool-must-be-outside-workspace'});
});

test('document image write returns only safe workspace refusal codes',async t=>{
  const file=join(scratch(t),'page.png');writeFileSync(file,'image');
  const image={path:'page.png',sha256:sha('image'),bytes:5,width:1,height:1};
  const id='document-'+'a'.repeat(64),journal=new Map();
  let refusal;
  const documents=new DocumentTools({binding,guard(){},bindingGuard(){},imageCapable:()=>true,
    journal:{put:(key,value)=>journal.set(key,value)},inputFiles:{documentUploadCurrent:()=>true},
    factory:{open:()=>({
      runner:{info:()=>({workId:'work',uploadId:'upload',rootRequestId:'request'}),state:()=>'done'},
      store:{open:()=>({projection:{pages:[{pageNo:1,image,pictures:[]}]},imageFile:()=>file})}
    })},
    writeFiles:async()=>{throw Error(refusal);},maxResponseBytes:10000,maxImageBytes:1000});
  const write=documents.extension().tools.find(tool=>tool.name==='write_document_images');
  const imageId='page-image-'+digest({documentId:id,pageNo:1,path:image.path,sha256:image.sha256});
  for(const code of ['file-exists','not-writable','changed-on-disk','not-read','workspace-file-too-large','write-too-large','invalid-workspace-path','os-error']){
    refusal=code+': '+file;
    await assert.rejects(write.execute({documentId:id,images:[{path:'new.png',imageId}]},{callId:code},{}),
      {message:code==='os-error'?'document-local-operation-failed':code});
    assert.equal(journal.get('document-tool-error:work:'+code).message,refusal);
  }
});

test('deadline during review preserves the passed check status',()=>{
  const loop={checks:[{id:'unit',state:'passed'}],repairs:0,stoppedBy:'deadline'};
  assert.match(loopLine({...loop,deadlineInReview:true},true),/^Checks: passed\. Review: not run/);
  assert.match(loopLine(loop,true),/^Checks: not verified/);
});

test('rename conflict updates the title while keeping conversation metadata nodes',async()=>{
  class Element{
    children=[];dataset={};
    constructor(text='',className=''){this.text=text;this.className=className;}
    set textContent(text){this.text=text;this.children=[];}
    get textContent(){return this.text;}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    querySelector(selector){return this.children.find(child=>'.'+child.className===selector);}
    setAttribute(){}
    addEventListener(){}
    focus(){}
  }
  const source=readFileSync(new URL('../web/app.js',import.meta.url),'utf8');
  const render=source.slice(source.indexOf('function renderConversations()'),source.indexOf('function clearConversationSearch()'));
  const chat={id:'chat',title:'Original',pinned:true,topic:'Topic',match:{kind:'title',text:'Snippet'}},elements=new Map();
  const $=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
  $('conversation-query').value='';$('conversation-list');
  runInNewContext(render+'\nrenderConversations()',{
    $,conversations:new Map([[chat.id,chat]]),selectedConversation:'chat',current:null,trashView:false,nextConversationPage:null,
    searchUnavailable:false,sessionEpoch:1,csrf:'fixture',conversationTime:()=> '09:00',
    node:(_tag,text,className)=>new Element(text,className),button:(text,onclick)=>Object.assign(new Element(text),{onclick}),
    api:async()=>{throw Object.assign(Error('Conflict'),{code:'conversation-title-changed',currentTitle:'Current'});},error(){},
  });
  const [row,menu]=$('conversation-list').children[0].children,actions=menu.children[1];
  const original=[...row.children];
  actions.children[0].onclick();
  actions.children[0].children[0].value='Attempted name';
  await actions.children[2].children[0].onclick();
  assert.deepEqual(row.children,original);
  assert.deepEqual(original.map(node=>node.className),['conversation-title','conversation-time','conversation-topic','conversation-pin-label','conversation-snippet']);
  assert.equal(row.querySelector('.conversation-title').textContent,'Current');
});

test('prompt hints follow the configured agent and MCP capabilities',async t=>{
  assert.match(mainInstructions([]),/There is no shell or web search/);
  assert.doesNotMatch(mainInstructions([],{mcpConfigured:true}),/There is no shell or web search/);
  const root=scratch(t),workspace=join(root,'workspace');mkdirSync(workspace);
  for(const [route,advisor] of [['claude-agent',false],['pi-agent',false],['pi-agent',true]]){
    const profile=join(root,route+'-'+advisor),pi=route==='pi-agent';
    const {options,faux}=mainOptions(profile);
    options.workspace={root:workspace,files:['demo.md'],writablePaths:['demo.md'],checks:[check],execution:'trusted-local'};
    options.agentRoutes=[{route,kind:pi?'pi':'claude',executable:process.execPath,stateDir:join(profile,'agent'),loopChecks:['check'],
      grant:{...workerGrant(),cwd:workspace,models:pi?{'openai-codex/gpt-6.1-sol:medium':'openai'}:{'claude-sonnet-5-5':'claude'},
        candidateWorkspace:{root:profile+'-candidate'}}}];
    if(advisor)options.agentRoutes.push({route:'claude-discuss',kind:'claude',executable:process.execPath,stateDir:join(profile,'advisor'),
      grant:{...workerGrant(),id:'advisor',cwd:workspace,models:{'claude-opus-5-5':'claude'}}});
    options.approveAgent=()=>true;
    let prompt;
    faux.setResponses([context=>{prompt=JSON.stringify(context);return fauxAssistantMessage('Done.');}]);
    const main=await openMain(options);
    try{
      await main.run('hints','Read the operating instructions.');
      assert.match(prompt,/Child agents: start_agent/);
      assert.equal(prompt.includes('call ask_advisor (Claude leads)'),advisor);
      assert.equal(prompt.includes('When briefing pi-agent'),pi);
    }finally{await main.close();}
  }
});
