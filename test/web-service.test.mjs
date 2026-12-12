import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {request} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb,validateExternalOrigin} from '../src/runtime/host/web-service.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {ProviderUsageMonitor} from '../src/runtime/usage/provider-usage-monitor.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
async function fixture(t,authorize=async()=>({apiKey:'test'}),memory=false,externalOrigin,accessMode,allowLocalOrigin=false){
  const root=mkdtempSync(join(tmpdir(),'mira-web-')),accessCode=randomBytes(32).toString('base64url');
  const faux=fauxProvider({api:'web-test',tokensPerSecond:0});
  faux.setResponses(['delivered','follow-up'].map(message=>fauxAssistantMessage(message)));
  const models=createModels();models.setProvider(faux.provider);
  const config={directory:join(root,'main'),workId:'work',models,authorize,sources:[],
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10}};
  if(memory)config.memory={file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private'],...(memory==='personal'?{personal:true}:{})};
  const options={inboxFile:join(root,'service.sqlite'),openWork:()=>openMain(config)};
  const service=new MainService(options);
  const webOptions={service,workId:'work',conversationId:'chat',accessCode,port:0,externalOrigin,accessMode,allowLocalOrigin};
  let web=await serveMainWeb(webOptions);
  const cleanup=[];
  t.after(async()=>{await web.close();await service.close();for(const close of cleanup)close();rmSync(root,{recursive:true,force:true});});
  const f={service,faux,accessCode,config,cleanup,get web(){return web;},
    async restartWeb(){await web.close();web=await serveMainWeb(webOptions);},
    request(path,{auth,data,headers={},signal,method}={}){return fetch(web.localOrigin+path,{signal,method:method??(data===undefined?'GET':'POST'),
      headers:{...(auth?{Cookie:auth.cookie,'X-Mira-CSRF':auth.csrf}:{}),...(data!==undefined?{Origin:web.origin,'Content-Type':'application/json'}:{}),...headers},
      body:data===undefined?undefined:JSON.stringify(data)});},
    async login(){const res=await f.request('/api/login',{data:{code:accessCode}});assert.equal(res.status,200);
      assert.match(res.headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);return {cookie:res.headers.get('set-cookie').split(';')[0],csrf:(await res.json()).csrf};}};
  return f;
}
test('authenticated state exposes local resources without inference or unconfigured route claims',async t=>{
 const f=await fixture(t);
 assert.equal((await f.request('/api/state')).status,401);
 const auth=await f.login(),state=await (await f.request('/api/state',{auth})).json();
 assert.equal(state.resources.main.counted,0);assert.equal(state.resources.main.remainingCalls,10);
 assert.deepEqual(state.resources.workers,{agy:null});assert.equal(state.resources.openRouter.connected,false);
 assert.equal(state.resources.openRouter.spentUsd,null);assert.equal(f.faux.state.callCount,0);
});

test('owner can reconcile cross-conversation and prior-grant pool holds through the existing web API',async t=>{
 const f=await fixture(t),auth=await f.login();
 const model='gemini-3.8-flash-medium',pool='gemini';
 let workerCalls=0;
 f.config.workerGrant={id:'current',expiresAt:Date.now()+60000,maxCalls:4,executable:process.execPath,cwd:f.config.directory,
  models:{[model]:pool},timeoutMs:3000};
 f.config.approveWorker=()=>true;
 f.config.runWorker=async()=>{workerCalls++;throw Error('unexpected worker call');};
 const main=await f.service.main('work');
 const db=new DatabaseSync(join(f.config.directory,'agy.sqlite'));
 try{
  const insert=db.prepare('INSERT INTO agy_attempts VALUES (?,?,?,?,?,?,?,?,?,?)');
  const foreignResult=JSON.stringify({reason:'timeout',prompt:'private prompt',response:'private response',stdout:'private stdout',stderr:'private stderr'});
  insert.run('foreign-attempt','current','fingerprint','foreign-work',1,model,pool,null,'unconfirmed',foreignResult);
  insert.run('crashed-attempt','prior','fingerprint','work',1,model,pool,null,'running','invalid JSON');
  const expected=[{id:'foreign-attempt',state:'unconfirmed',pool,crossConversation:true,reason:'timeout'},
    {id:'crashed-attempt',state:'running',pool,crossConversation:false}];
  const status=main.status();
  assert.deepEqual(status.workers,[]);
  assert.deepEqual(status.poolRecoveryWorkers,expected);
  assert.doesNotMatch(JSON.stringify(status.resources),/foreign-attempt|foreign-work|private/);

  const response=await f.request('/api/state',{auth});assert.equal(response.status,200);
  const state=await response.json();
  assert.deepEqual(state.workers,[]);
  assert.deepEqual(state.poolRecoveryWorkers,expected.map(hold=>({...hold,category:'result-unknown'})));
  assert.doesNotMatch(JSON.stringify(state),/foreign-work|private prompt|private response|private stdout|private stderr/);

  const reconcile=(callId,headers)=>f.request('/api/reconcile',{auth,headers,data:{callId,target:'worker'}});
  assert.equal((await reconcile('foreign-attempt',{'X-Mira-CSRF':'bad'})).status,403);
  assert.equal((await reconcile('foreign-attempt',{Origin:'https://other.example'})).status,403);
  const missing=await reconcile('missing-attempt');assert.equal(missing.status,404);
  assert.deepEqual(await missing.json(),{error:'recovery-selection-required-see-status'});
  const first=await reconcile('foreign-attempt');assert.equal(first.status,200);
  assert.deepEqual((await first.json()).poolRecoveryWorkers,[{...expected[1],category:'result-unknown'}]);
  assert.throws(()=>main.reconcile('worker',{outcome:'sent-unknown',executionStopped:true,evidence:'test decision'}),
    {message:'recovery-selection-required-see-status'});
  const last=await reconcile('crashed-attempt');assert.equal(last.status,200);
  const after=await last.json();assert.deepEqual(after.poolRecoveryWorkers,[]);
  assert.equal(after.resources.workers.agy.pools.gemini.needsReconciliation,false);
  assert.deepEqual(db.prepare('SELECT state,result FROM agy_attempts ORDER BY rowid').all().map(r=>[r.state,r.result]),
    [['reconciled-sent-unknown',foreignResult],['reconciled-sent-unknown','invalid JSON']]);
  assert.deepEqual(db.prepare('SELECT originalState,decision FROM recovery_decisions ORDER BY rowid').all().map(row=>{
    const decision=JSON.parse(row.decision);return [row.originalState,decision.outcome,decision.executionStopped];
  }),[['unconfirmed','sent-unknown',true],['running','sent-unknown',true]]);
  assert.equal(f.faux.state.callCount,0);assert.equal(workerCalls,0);
 }finally{db.close();}
});

test('authenticated state summarizes context capacity and compaction without inference',async t=>{
 const f=await fixture(t),auth=await f.login(),original=f.service.status.bind(f.service);
 let contextProjection;
 f.service.status=async workId=>{const status=await original(workId);
  return {...status,main:{...status.main,contextProjection}};};
 const read=async()=>{const response=await f.request('/api/state',{auth});assert.equal(response.status,200);return response.json();};
 for(const blank of [undefined,'invalid',{}, {stats:false},{stats:{}},{stats:{capacity:{state:'above-target'}}}]){
  contextProjection=blank;
  assert.equal(Object.hasOwn(await read(),'contextStatus'),false);
 }
 const capacity={inputTokens:50000,hardInputCap:100000,contextWindow:196608,state:'within-target'};
 const base={inputTokens:50000,hardInputCap:100000,contextWindow:196608,percent:50,archivedOutputs:0,omittedTurns:0};
 const cases=[
  ['pressure count wins',{capacity,pressure:{selectedInputTokens:12345}},{...base,level:'ok',inputTokens:12345,percent:12}],
  ['null pressure count falls back',{capacity,pressure:{selectedInputTokens:null}},{...base,level:'ok'}],
  ['local archives',{capacity,archivedOutputs:3},{...base,level:'compact',archivedOutputs:3}],
  ['active turn thinking compacted',{capacity,pressure:{selectedProjection:'active-turn-compacted'}},{...base,level:'compact'}],
  ['cloud archives',{archivedOutputs:4},{level:'compact',archivedOutputs:4,omittedTurns:0}],
  ...['recent3','recent1'].map(selectedProjection=>[selectedProjection,{capacity,pressure:{selectedProjection}},{...base,level:'compact'}]),
  ['above target',{capacity:{...capacity,state:'above-target'}},{...base,level:'compact'}],
  ['old turns omitted',{capacity,archivedOutputs:1,pressure:{omittedTurns:2}},{...base,level:'high',archivedOutputs:1,omittedTurns:2}],
  ['75% after rounding',{capacity:{...capacity,inputTokens:74999}},{...base,level:'high',inputTokens:74999,percent:75}],
  ['just below 95%',{capacity:{...capacity,inputTokens:94000}},{...base,level:'high',inputTokens:94000,percent:94}],
  ['95% with omitted turns',{capacity:{...capacity,inputTokens:95000},pressure:{omittedTurns:1}},
   {...base,level:'full',inputTokens:95000,percent:95,omittedTurns:1}],
  ['blocked with invalid numbers',{capacity:{state:'blocked',inputTokens:Infinity,hardInputCap:'100000',contextWindow:0},
   archivedOutputs:Number.MAX_SAFE_INTEGER+1,pressure:{omittedTurns:-1}},{level:'full',archivedOutputs:0,omittedTurns:0}],
 ];
 for(const [name,stats,expected] of cases){
  contextProjection={stats};
  assert.deepEqual((await read()).contextStatus,expected,name);
 }
 assert.equal(f.faux.state.callCount,0);
});

test('agent route resources render and their unresolved pools block follow-up',async t=>{
 const f=await fixture(t),auth=await f.login(),original=f.service.status.bind(f.service);
 let held=false;
 f.service.status=async workId=>{const status=await original(workId);return {...status,main:{...status.main,
  resources:{...status.main.resources,workers:{...status.main.resources.workers,agents:{'claude-agent':{pools:{anthropic:{needsReconciliation:held,quotaExhausted:false,rateLimited:false}}}}}},
  active:{requestId:'agent-held-input',finished:false,stopped:{state:'blocked',message:'stopped',evidence:[],recovery:{reason:'not-sent',safeToContinue:true}}}}};};
 for(const value of [false,true]){held=value;const response=await f.request('/api/state',{auth});assert.equal(response.status,200);
  const state=await response.json();assert.equal(state.active.stopped.nextAction,held?'host-review':'follow-up');}
 assert.equal(f.faux.state.callCount,0);
});
test('quota refresh requires authenticated POST and CSRF, coalesces observations and never submits Main work',async t=>{
 const f=await fixture(t);let probes=0;
 const monitor=new ProviderUsageMonitor(join(f.config.directory,'quota.json'),async()=>{probes++;return {
  claude:{schema:'mira-provider-usage-v1',route:'pi-anthropic',state:'observed',observedAt:new Date().toISOString(),
   windows:[{id:'five_hour',usedPercent:100,resetsAt:new Date().toISOString()}],inferenceCalls:0}};});
 f.config.providerUsage=monitor;
 assert.equal((await f.request('/api/provider-usage/refresh',{data:{}})).status,401);
 const auth=await f.login();
 assert.equal((await f.request('/api/provider-usage/refresh',{auth})).status,404);
 assert.equal((await f.request('/api/provider-usage/refresh',{auth,data:{},headers:{'X-Mira-CSRF':'wrong'}})).status,403);
 assert.equal((await f.request('/api/provider-usage/refresh',{auth,data:{route:'untrusted'}})).status,400);
 assert.equal(probes,0);
 const before=await(await f.request('/api/state',{auth})).json();assert.equal(before.resources.providerUsage.state,'not-queried');
 const results=await Promise.all([f.request('/api/provider-usage/refresh',{auth,data:{}}),f.request('/api/provider-usage/refresh',{auth,data:{}})]);
 assert.ok(results.every(r=>r.status===200));assert.equal(probes,1);
 const after=await(await f.request('/api/state',{auth})).json();assert.equal(after.resources.providerUsage.routes.claude.windows[0].remainingPercent,0);
 assert.deepEqual(after.calls,[]);assert.deepEqual(after.inputs,[]);assert.equal(f.faux.state.callCount,0);await monitor.close();
});

test('authenticated recovery projection reveals scoped IDs and safe reasons without raw provider material',async t=>{
 const f=await fixture(t),auth=await f.login(),original=f.service.status.bind(f.service);
 f.service.status=async workId=>{const status=await original(workId);return {...status,main:{...status.main,
   calls:[{id:'other-work-secret-id',state:'unconfirmed'},{id:'local-call',state:'not-started'}],
   recoveryCalls:[{id:'local-call',state:'not-started'}],
   active:{requestId:'local-input',finished:false,stopped:{state:'blocked',message:'SECRET transport raw text',evidence:['SECRET'],
     recovery:{reason:'not-sent',safeToContinue:true}}},
   workers:[{id:'worker-one',state:'rate-limited',pool:'google',reason:'rate-limited',stdout:'SECRET',response:'SECRET',
     progress:{cursor:8,lastTool:'view_file',eventCounts:{tool:2,SECRET:3},mailbox:{queued:1,SECRET:5},stdout:'SECRET'}},
     {id:'worker-two',state:'unconfirmed',pool:'google',reason:'SECRET arbitrary provider error'}]}};};
 const state=await (await f.request('/api/state',{auth})).json();
 assert.deepEqual(state.recoveryCalls,[{id:'local-call',state:'not-started',category:'not-sent'}]);
 assert.equal(state.calls[0].id,undefined);assert.equal(state.active.stopped.reason,'not-sent');
 assert.equal(state.active.stopped.nextAction,'host-review','Current unknown holds override a prior safe settlement');
 assert.equal(state.workers[0].reason,'rate-limited');assert.equal(state.workers[1].reason,'unknown');
 assert.deepEqual(state.workers[0].progress,{cursor:8,lastTool:'view_file',eventCounts:{tool:2},mailbox:{queued:1}});
 assert.doesNotMatch(JSON.stringify(state),/SECRET|other-work-secret-id/);assert.equal(f.faux.state.callCount,0);
 assert.equal((await f.request('/api/reconcile',{auth,data:{target:'main'}})).status,400);
});

test('worker deadline and progress HTTP projection permits only safe numeric observations',async t=>{
 const f=await fixture(t),auth=await f.login(),original=f.service.status.bind(f.service);
 f.service.status=async workId=>{const status=await original(workId);return {...status,main:{...status.main,workers:[{
  id:'progress-worker',state:'unconfirmed',pool:'google',progress:{cursor:1,quietMs:0,lastObservedAt:null,completedEdits:2,
   timing:{startedAt:0,finishedAt:null,timeoutMs:1000,maximumTimeoutMs:3000,deadlineAt:1000,remainingMs:0,reason:'SECRET'},
   toolSteps:{completed:3,failed:1,running:0,SECRET:5},response:'SECRET'}},{id:'invalid-worker',state:'unconfirmed',pool:'google',
  progress:{cursor:-1,quietMs:-1,lastObservedAt:'SECRET',completedEdits:1.2,timing:{startedAt:-1,timeoutMs:'SECRET',remainingMs:Infinity},
   toolSteps:{completed:1.2,failed:-1,running:'SECRET'}}}]}};};
 const state=await (await f.request('/api/state',{auth})).json(),[valid,invalid]=state.workers.map(w=>w.progress);
 assert.deepEqual(valid,{cursor:1,timing:{startedAt:0,finishedAt:null,timeoutMs:1000,maximumTimeoutMs:3000,deadlineAt:1000,remainingMs:0},
  toolSteps:{completed:3,failed:1,running:0},completedEdits:2,lastObservedAt:null,quietMs:0,eventCounts:{},mailbox:{}});
 assert.deepEqual(invalid,{cursor:0,timing:{},toolSteps:{},eventCounts:{},mailbox:{}});
 assert.doesNotMatch(JSON.stringify(state),/SECRET/);assert.equal(f.faux.state.callCount,0);
});

test('pre-send failure exposes a stopped reason and a safe follow-up without inferring during state reads',async t=>{
 const f=await fixture(t,async()=>{throw Error('SECRET auth details');}),auth=await f.login();
 await f.request('/api/messages',{auth,data:{clientRequestId:'denied',revision:1,message:'Keep all files local'}});await f.service.waitForIdle();
 const state=await (await f.request('/api/state',{auth})).json();
 assert.equal(state.recoveryCalls.length,1);assert.ok(state.recoveryCalls[0].id);
 assert.equal(state.recoveryCalls[0].category,'not-sent');assert.equal(state.active.stopped.reason,'not-sent');
 assert.equal(state.active.stopped.nextAction,'follow-up');assert.doesNotMatch(JSON.stringify(state),/SECRET/);
 assert.equal(f.faux.state.callCount,0);
});

test('legacy stopped receipt without host safety evidence never promises safe follow-up',async t=>{
 const f=await fixture(t),auth=await f.login(),original=f.service.status.bind(f.service);
 f.service.status=async workId=>{const status=await original(workId);return {...status,main:{...status.main,
   active:{requestId:'legacy-input',finished:false,stopped:{message:'Continue now',state:'blocked',evidence:[]}}}};};
 const state=await (await f.request('/api/state',{auth})).json();
 assert.deepEqual(state.active.stopped,{reason:'unknown',nextAction:'host-review'});assert.equal(f.faux.state.callCount,0);
});

test('Markdown modules are served locally without exposing the dependency tree or relaxing CSP',async t=>{
 const f=await fixture(t);
 for(const path of ['/markdown.js','/marked.js']){const response=await f.request(path);assert.equal(response.status,200);
  assert.match(response.headers.get('content-type'),/javascript/);assert.match(response.headers.get('content-security-policy'),/script-src 'self'/);
  assert.ok((await response.text()).length>100);}
 assert.equal((await f.request('/node_modules/marked/package.json')).status,404);assert.equal(f.faux.state.callCount,0);
});

test('topic HTTP reads enforce login and snapshot freshness, preserve provenance and never infer',async t=>{
 const f=await fixture(t);f.config.historyCatalog=()=>['work'];f.service.inbox.registerConversation('chat','work');
 const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 f.faux.setResponses([tool('set_conversation_topics',{quote:'topic-source',expectedVersion:0,topics:['研究','程式'],reason:'User topic'}),
  fauxAssistantMessage('classified')]);
 assert.equal((await f.request('/api/topics')).status,401);const auth=await f.login();
 const submitted=await f.request('/api/messages',{auth,data:{clientRequestId:'topic-first',revision:1,message:'topic-source'}});assert.equal(submitted.status,202);
 const input=await submitted.json();await f.service.waitForIdle();
 const count=f.faux.state.callCount,page=await (await f.request('/api/topics',{auth})).json();
 assert.equal(page.total,1);assert.equal(page.items[0].conversationId,'chat');assert.equal(page.items[0].requestId,input.id);
 assert.equal(page.items[0].source,undefined);const id=page.items[0].id;
 const details=await (await f.request('/api/topics/record?id='+id,{auth})).json();assert.equal(details.record.source.quote,'topic-source');
 assert.equal(f.faux.state.callCount,count);assert.equal((await f.request('/api/topics?offset=-1',{auth})).status,400);
 f.faux.setResponses([tool('set_conversation_topics',{id,expectedVersion:1,topics:[],reason:'User removal'}),fauxAssistantMessage('removed')]);
 await f.request('/api/messages',{auth,data:{clientRequestId:'topic-remove',revision:1,message:'Remove the classification'}});await f.service.waitForIdle();
 assert.equal((await f.request('/api/topics?view='+page.view,{auth})).status,409);
 assert.equal((await (await f.request('/api/topics',{auth})).json()).total,0);
});
test('web requires login, same-origin and CSRF; static client does not disclose private state or access code',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request('/api/state')).status,401);
  const page=await f.request('/');assert.equal(page.status,200);assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  assert.ok(!(await page.text()).includes(f.accessCode));
  assert.equal((await f.request('/api/login',{data:{code:f.accessCode},headers:{Origin:'https://unrelated.invalid'}})).status,403);
  const auth=await f.login();assert.equal((await f.request('/api/state',{auth})).status,200);
  assert.equal((await f.request('/api/messages',{auth,data:{clientRequestId:'a',message:'hello',revision:1},headers:{'X-Mira-CSRF':'wrong'}})).status,403);
  const wrongHost=await new Promise((resolve,reject)=>{const req=request(f.web.origin+'/api/state',
    {headers:{Host:'unrelated.invalid',Cookie:auth.cookie}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(wrongHost,403);
  assert.equal((await f.request('/api/reconcile',{auth,data:{target:'main'}})).status,400);
  assert.equal(f.faux.state.callCount,0);assert.deepEqual(f.service.inbox.list('work'),[]);
});

test('cross-site top-level links may open only the static landing page, never authenticated APIs or mutations',async t=>{
  const f=await fixture(t,undefined,false,'https://mira.example.ts.net');
  const raw=(path,headers,method='GET')=>new Promise((resolve,reject)=>{
    const req=request(f.web.localOrigin+path,{method,headers},res=>{const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end();
  });
  const navigation={'Sec-Fetch-Site':'cross-site','Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document'};
  for(const extra of [{},{Origin:'https://chatgpt.com'}]){
    const page=await raw('/',{...navigation,...extra});assert.equal(page.status,200);
    assert.match(page.headers['content-type'],/text\/html/);assert.equal(page.headers['set-cookie'],undefined);
    assert.ok(!page.body.includes(f.accessCode));assert.match(page.headers['content-security-policy'],/frame-ancestors 'none'/);
  }
  const auth=await f.login();
  for(const [path,headers,method] of [
    ['/api/session',{...navigation,Cookie:auth.cookie,Origin:f.web.origin}],
    ['/api/state',{...navigation,Cookie:auth.cookie,Origin:'https://chatgpt.com'}],
    ['/api/login',{...navigation,Origin:f.web.origin},'POST'],
    ['/api/messages',{...navigation,Cookie:auth.cookie,Origin:f.web.origin,'X-Mira-CSRF':auth.csrf},'POST'],
    ['/app.js',navigation],
    ['/',{...navigation,'Sec-Fetch-Dest':'iframe'}],
    ['/',{...navigation,'Sec-Fetch-Mode':'cors','Sec-Fetch-Dest':'empty'}],
    ['/',{'Sec-Fetch-Site':'cross-site'}],
    ['/',{...navigation,Host:'unrelated.invalid'}],
    ['/',navigation,'POST'],
  ])assert.equal((await raw(path,headers,method)).status,403,path);
  assert.equal((await f.request('/api/state')).status,401);
  assert.equal((await f.request('/api/state',{auth})).status,200);
  assert.equal(f.faux.state.callCount,0);assert.deepEqual(f.service.inbox.list('work'),[]);
});

test('HTTPS proxy mode pins the origin and secure cookie; forwarded identity never authenticates',async t=>{
  const externalOrigin='https://mira.example.ts.net',f=await fixture(t,undefined,false,externalOrigin);
  assert.equal(f.web.origin,externalOrigin);assert.match(f.web.localOrigin,/^http:\/\/127\.0\.0\.1:/);
  const spoof={'X-Forwarded-Host':'evil.invalid','X-Forwarded-Proto':'http','Tailscale-User-Login':'owner@example.invalid'};
  assert.equal((await f.request('/api/state',{headers:spoof})).status,401);
  for(const origin of ['http://mira.example.ts.net',f.web.localOrigin,'https://other.example.ts.net','null'])
    assert.equal((await f.request('/api/login',{data:{code:f.accessCode},headers:{...spoof,Origin:origin}})).status,403);
  const login=await f.request('/api/login',{data:{code:f.accessCode},headers:spoof});assert.equal(login.status,200);
  const cookie=login.headers.get('set-cookie');assert.match(cookie,/^__Host-mira_session=/);assert.match(cookie,/; Secure$/);assert.doesNotMatch(cookie,/Domain=/);
  const auth={cookie:cookie.split(';')[0],csrf:(await login.json()).csrf};
  // Exercise retained Host as well as the loopback Host used by request(). No actual TLS/tailnet in this fixture.
  const hostStatus=host=>new Promise((resolve,reject)=>{const req=request(f.web.localOrigin+'/api/state',
    {headers:{Host:host,Cookie:auth.cookie,Origin:externalOrigin,...spoof}},res=>{res.resume();resolve(res.statusCode);});req.on('error',reject);req.end();});
  assert.equal(await hostStatus('mira.example.ts.net'),200);assert.equal(await hostStatus('evil.invalid'),403);
  const data={clientRequestId:'proxy-one',message:'via private HTTPS proxy',revision:1};
  assert.equal((await f.request('/api/messages',{auth,data,headers:{'X-Mira-CSRF':'wrong'}})).status,403);
  const saved=await (await f.request('/api/messages',{auth,data})).json();await f.service.waitForIdle();
  assert.equal(f.service.inbox.get(saved.id).state,'answered');assert.equal(f.faux.state.callCount,1);
  assert.equal((await (await f.request('/api/messages',{auth,data})).json()).id,saved.id);
  const abort=new AbortController(),events=await f.request('/api/events',{auth,signal:abort.signal});
  assert.match(Buffer.from((await events.body.getReader().read()).value).toString(),/"kind":"settled"/);abort.abort();
  await f.restartWeb();assert.equal((await f.request('/api/state',{auth})).status,401);
  const fresh=await f.login();assert.equal((await (await f.request('/api/state',{auth:fresh})).json()).inputs[0].outcome.message,'delivered');
  assert.equal(f.faux.state.callCount,1);
});

for(const accessMode of ['paired','private-network']){
  test(`unified ${accessMode} mode shares the inbox and isolates origin sessions`,async t=>{
    const externalOrigin='https://mira.example.ts.net',f=await fixture(t,undefined,false,externalOrigin,accessMode,true);
    const local={Origin:f.web.localOrigin},external={Host:new URL(externalOrigin).host,Origin:externalOrigin};
    const rewritten={Origin:externalOrigin};
    const send=(path,headers,{auth,data}={})=>new Promise((resolve,reject)=>{
      const req=request(f.web.localOrigin+path,{method:data===undefined?'GET':'POST',headers:{
        ...(auth?{Cookie:auth.cookie,'X-Mira-CSRF':auth.csrf}:{}),...(data===undefined?{}:{'Content-Type':'application/json'}),...headers,
      }},res=>{
        const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('error',reject);
        res.on('end',()=>{
          try{resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0],body:JSON.parse(Buffer.concat(chunks).toString())});}
          catch(error){reject(error);}
        });
      });
      req.on('error',reject);req.end(data===undefined?undefined:JSON.stringify(data));
    });
    const credentials={data:{code:f.accessCode}};
    const ticket=await send('/api/local-launch',local,credentials);assert.equal(ticket.status,200);
    const exchange={data:{ticket:ticket.body.ticket}};
    assert.equal((await send('/api/local-launch',external,credentials)).status,404);
    assert.equal((await send('/api/local-login',rewritten,exchange)).status,404);
    const sessionFrom=(res,secure)=>{
      assert.equal(res.status,200);
      assert.match(res.cookie,secure ? /^__Host-mira_session=/ : /^mira_session=/);
      assert.match(res.cookie,/; HttpOnly; SameSite=Strict; Path=\//);
      assert.equal(res.cookie.endsWith('; Secure'),secure);
      assert.ok(res.body.csrf);
      return {cookie:res.cookie.split(';')[0],csrf:res.body.csrf};
    };
    const ticketAuth=sessionFrom(await send('/api/local-login',local,exchange),false);
    const paired=accessMode==='paired';
    const localAuth=paired?ticketAuth:sessionFrom(await send('/api/session',local),false);
    const externalAuth=sessionFrom(paired?await send('/api/login',external,credentials)
      :await send('/api/session',{Host:external.Host}),true);
    const rewrittenSession=await send('/api/session',rewritten,{auth:externalAuth});
    assert.equal(rewrittenSession.status,200);
    assert.equal(rewrittenSession.cookie,undefined);
    assert.equal(rewrittenSession.body.csrf,externalAuth.csrf);

    // Renaming a cookie also fails, proving the session itself is bound to its origin.
    for(const [headers,auth,renamed] of [
      [external,localAuth,'__Host-'+localAuth.cookie],
      [local,externalAuth,externalAuth.cookie.replace(/^__Host-/,'')],
    ]){
      assert.equal((await send('/api/state',headers,{auth})).status,401);
      assert.equal((await send('/api/state',headers,{auth:{...auth,cookie:renamed}})).status,401);
    }
    const forwarded={'X-Forwarded-Host':external.Host,'X-Forwarded-Proto':'https','Tailscale-User-Login':'owner@example.invalid'};
    assert.equal((await send('/api/state',forwarded,{auth:externalAuth})).status,401);
    assert.equal((await send('/api/state',forwarded,{auth:localAuth})).status,200);
    assert.equal((await send('/api/state',{...forwarded,Host:'evil.invalid'},{auth:externalAuth})).status,403);
    for(const headers of [
      {...external,Origin:f.web.localOrigin},{...external,Origin:'https://evil.invalid'},{...external,'Sec-Fetch-Site':'cross-site'},
    ])assert.equal((await send('/api/state',headers,{auth:externalAuth})).status,403);

    for(const [from,auth,other,otherAuth,clientRequestId,answer] of [
      [local,localAuth,external,externalAuth,'from-local','delivered'],
      [rewritten,externalAuth,local,localAuth,'from-external','follow-up'],
    ]){
      const data={clientRequestId,message:clientRequestId,revision:1};
      assert.equal((await send('/api/messages',from,{auth:{...auth,csrf:otherAuth.csrf},data})).status,403);
      const sent=await send('/api/messages',from,{auth,data});assert.equal(sent.status,202);
      await f.service.waitForIdle();
      const state=await send('/api/state',other,{auth:otherAuth});assert.equal(state.status,200);
      assert.equal(state.body.inputs.find(item=>item.id===sent.body.id)?.outcome.message,answer);
    }
    assert.equal(f.faux.state.callCount,2);
    const signedOut=await send('/api/logout',external,{auth:externalAuth,data:{}});
    assert.equal(signedOut.status,200);assert.match(signedOut.cookie,/^__Host-mira_session=; .*Max-Age=0; Secure$/);
    assert.equal((await send('/api/state',external,{auth:externalAuth})).status,401);
    assert.equal((await send('/api/state',local,{auth:localAuth})).status,200);
    const localSignedOut=await send('/api/logout',local,{auth:localAuth,data:{}});
    assert.equal(localSignedOut.status,200);assert.match(localSignedOut.cookie,/^mira_session=; .*Max-Age=0$/);
  });
}

test('external origin must be one canonical HTTPS origin without path, credentials or discovery from headers',()=>{
  for(const value of ['http://mira.example.ts.net','https://user:pass@mira.example.ts.net','https://mira.example.ts.net/',
    'https://mira.example.ts.net/path','https://mira.example.ts.net?x=1','https://mira.example.ts.net#x','https://MIRA.example.ts.net','not-a-url'])
    assert.throws(()=>validateExternalOrigin(value),/canonical-https/);
  assert.equal(validateExternalOrigin('https://mira.example.ts.net:8443'),'https://mira.example.ts.net:8443');
});
test('web submission is durable and deduplicated; stale page revision is rejected without inference',async t=>{
  const f=await fixture(t),auth=await f.login(),data={clientRequestId:'stable',message:'original',revision:1};
  const first=await f.request('/api/messages',{auth,data}),item=await first.json();assert.equal(first.status,202);
  const replay=await f.request('/api/messages',{auth,data});assert.equal((await replay.json()).id,item.id);
  await f.service.waitForIdle();assert.equal(f.faux.state.callCount,1);
  assert.equal((await f.request('/api/messages',{auth,data:{...data,message:'conflict'}})).status,409);
  assert.equal((await f.request('/api/amend',{auth,data:{revision:1}})).status,200);
  assert.equal((await f.request('/api/messages',{auth,data:{...data,clientRequestId:'old-page'}})).status,409);
  assert.equal(f.faux.state.callCount,1);
  const state=await (await f.request('/api/state',{auth})).json();assert.equal(state.revision,2);assert.equal(state.inputs[0].outcome.message,'delivered');
  assert.equal(JSON.stringify(state).includes('apiKey'),false);
});
test('disconnect and web listener restart do not cancel Main; authenticated reconnect replays committed events',async t=>{
  let entered,release;const started=new Promise(resolve=>entered=resolve);
  const f=await fixture(t,()=>{entered();return new Promise(resolve=>release=()=>resolve({apiKey:'test'}));}),auth=await f.login();
  const input=await (await f.request('/api/messages',{auth,data:{clientRequestId:'one',message:'long work',revision:1}})).json();await started;
  const controller=new AbortController(),stream=await f.request('/api/events',{auth,signal:controller.signal}),reader=stream.body.getReader();
  const chunk=await reader.read();assert.match(Buffer.from(chunk.value).toString(),/event: update/);controller.abort();
  await f.restartWeb();release();await f.service.waitForIdle();assert.equal(f.faux.state.callCount,1);
  assert.equal(f.service.inbox.get(input.id).state,'answered');
  assert.equal((await f.request('/api/state',{auth})).status,401);
  const newAuth=await f.login(),abort=new AbortController();
  const reconnect=await f.request('/api/events?after=0',{auth:newAuth,headers:{'Last-Event-ID':'2'},signal:abort.signal});
  const event=await reconnect.body.getReader().read(),text=Buffer.from(event.value).toString();abort.abort();
  assert.match(text,/"kind":"settled"/);assert.doesNotMatch(text,/"kind":"submitted"/);
  assert.equal(f.faux.state.callCount,1);
});
test('web stop persists pause; logout revokes a session and its event stream',async t=>{
  let entered;const started=new Promise(resolve=>entered=resolve);
  const f=await fixture(t,signal=>{entered();return new Promise((resolve,reject)=>{
    const stop=()=>reject(Error('stopped'));signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop();});});
  const auth=await f.login();await f.request('/api/messages',{auth,data:{clientRequestId:'one',message:'held',revision:1}});await started;
  await f.request('/api/messages',{auth,data:{clientRequestId:'two',message:'queued',revision:1}});
  const stopped=await f.request('/api/stop',{auth,data:{}});assert.equal(stopped.status,200);
  assert.deepEqual(f.service.inbox.list('work').map(item=>item.state),['queued','blocked']);assert.equal(f.service.inbox.isPaused('work'),true);
  const controller=new AbortController(),stream=await f.request('/api/events?after=999',{auth,signal:controller.signal}),reader=stream.body.getReader();
  await f.request('/api/logout',{auth,data:{}});assert.equal((await reader.read()).done,true);controller.abort();
  assert.equal((await f.request('/api/state',{auth})).status,401);assert.equal(f.faux.state.callCount,0);
});
test('invalid messages and login throttling do not touch the work ledger',async t=>{
  const f=await fixture(t),auth=await f.login();
  for(const data of [{},{clientRequestId:'../escape',message:'x',revision:1},{clientRequestId:'a',message:'',revision:1},{clientRequestId:'a',message:'x',revision:0}])
    assert.equal((await f.request('/api/messages',{auth,data})).status,400);
  assert.equal((await f.request('/api/events?after=NaN',{auth})).status,400);
  for(let i=0;i<10;i++)assert.equal((await f.request('/api/login',{data:{code:'wrong'}})).status,401);
  assert.equal((await f.request('/api/login',{data:{code:f.accessCode}})).status,429);
  assert.deepEqual(f.service.inbox.list('work'),[]);assert.equal(f.faux.state.callCount,0);
});

test('owner memory routes are scoped, authenticated, paginated and read-only, including withdrawn history',async t=>{
  const f=await fixture(t,undefined,true),store=new ContextMemory(f.config.memory.file);
  f.cleanup.push(()=>store.close());
  const access={scopes:['user:owner','project:other'],dataClasses:['private','restricted']};
  const record=(id,extra={})=>({id,expectedVersion:0,scope:'user:owner',kind:'fact',title:'記錄 '+id,
    statement:'body-only-'+id,conditions:'一般情境',topics:['literal%'],origin:'user-statement',status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:synthetic',hash:digest('source-only-'+id),quote:'source-only-'+id},reason:'user requested',...extra});
  for(let i=0;i<22;i++)store.write('create-'+i,record('item-'+String(i).padStart(2,'0')),access);
  store.write('candidate',record('guess',{origin:'assistant-inference',status:'candidate'}),access);
  store.write('hidden',record('hidden',{scope:'project:other',statement:'out-of-scope-secret'}),access);
  store.write('restricted',record('restricted',{dataClass:'restricted',statement:'restricted-secret'}),access);
  for(let v=1;v<23;v++)store.write('edit-'+v,record('item-00',{expectedVersion:v,status:v===22?'retracted':'active',statement:'revised-body-'+v}),access);
  const before=store.export(access),paths=['/api/memory','/api/memory/record?id=item-00','/api/memory/version?id=item-00&version=1','/api/memory/export'];
  for(const path of paths)assert.equal((await f.request(path)).status,401);
  const auth=await f.login(),get=async path=>{const response=await f.request(path,{auth});assert.equal(response.status,200);return response.json();};
  const first=await get('/api/memory');assert.equal(first.total,22);assert.equal(first.items.length,20);assert.equal(first.nextOffset,20);
  assert.ok(first.items.some(item=>item.id==='guess'));assert.ok(first.items.every(item=>item.id!=='item-00'));
  assert.doesNotMatch(JSON.stringify(first),/body-only|source-only|out-of-scope-secret|restricted-secret/);
  const second=await get('/api/memory?offset=20&view='+first.view);assert.equal(second.items.length,2);assert.equal(second.nextOffset,null);
  assert.equal(new Set([...first.items,...second.items].map(item=>item.id)).size,22);
  assert.equal((await get('/api/memory?query=literal%25')).total,22);assert.equal((await get('/api/memory?query=%25%25')).total,0);
  assert.equal((await get('/api/memory?retracted=1')).total,23);
  const detail=await get('/api/memory/record?id=item-00');assert.equal(detail.current.status,'retracted');assert.equal(detail.current.version,23);
  assert.equal(detail.history.total,23);assert.equal(detail.history.nextOffset,20);assert.equal(detail.history.items[0].version,23);
  assert.doesNotMatch(JSON.stringify(detail.history),/revised-body|source-only/);
  const tail=await get('/api/memory/record?id=item-00&offset=20');assert.deepEqual(tail.history.items.map(v=>v.version),[3,2,1]);
  assert.equal((await get('/api/memory/version?id=item-00&version=1')).record.statement,'body-only-item-00');
  for(const id of ['hidden','restricted','missing'])for(const route of ['record?id='+id,'version?id='+id+'&version=1'])
    assert.equal((await f.request('/api/memory/'+route,{auth})).status,404);
  for(const path of ['/api/memory?offset=-1','/api/memory?offset=NaN','/api/memory?retracted=true','/api/memory?query='+ 'a'.repeat(401),
    '/api/memory/record?id=../hidden','/api/memory/version?id=item-00&version=0'])assert.equal((await f.request(path,{auth})).status,400);
  const download=await f.request('/api/memory/export',{auth});assert.equal(download.status,200);
  assert.match(download.headers.get('content-disposition'),/attachment.*mira-memory.json/);assert.match(download.headers.get('cache-control'),/no-store/);
  const exported=await download.json();assert.equal(exported.records.length,23);assert.equal(exported.records.find(r=>r.current.id==='item-00').versions.length,23);
  assert.doesNotMatch(JSON.stringify(exported),/out-of-scope-secret|restricted-secret/);
  assert.equal((await f.request('/api/memory/record',{auth,data:{id:'item-00',statement:'overwrite'}})).status,404);
  assert.deepEqual(store.export(access),before);assert.equal(f.faux.state.callCount,0);assert.deepEqual(f.service.inbox.list('work'),[]);
  store.write('new',record('new'),access);
  assert.equal((await f.request('/api/memory?offset=20&view='+first.view,{auth})).status,409);
  await f.request('/api/logout',{auth,data:{}});for(const path of paths)assert.equal((await f.request(path,{auth})).status,401);
});

test('unconfigured memory is explicit without starting model work',async t=>{
  const f=await fixture(t),auth=await f.login();
  assert.equal((await (await f.request('/api/memory',{auth})).json()).enabled,false);
  for(const path of ['/api/memory/record?id=one','/api/memory/version?id=one&version=1','/api/memory/export']){
    const res=await f.request(path,{auth});assert.equal(res.status,404);assert.equal((await res.json()).error,'memory-disabled');
  }
  assert.equal(f.faux.state.callCount,0);
});

test('private-network mode connects without a pairing code, retains CSRF and reconnects after restart',async t=>{
 const f=await fixture(t,undefined,false,'https://mira.example.ts.net','private-network');
 const page=await f.request('/');assert.equal(page.status,200);assert.match(await page.text(),/data-access-mode="private-network"/);assert.equal(page.headers.get('set-cookie'),null);
 assert.equal((await f.request('/api/state')).status,401);
 assert.equal((await f.request('/api/login',{data:{code:f.accessCode}})).status,404);
 for(const headers of [{'Sec-Fetch-Site':'cross-site'},{Origin:'https://evil.invalid'},{Origin:'null'},{Host:'evil.invalid'}]){
  const blocked=await new Promise((resolve,reject)=>{const req=request(f.web.localOrigin+'/api/session',{headers},res=>{
   res.resume();res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']}));});req.on('error',reject);req.end();});
  assert.equal(blocked.status,403,JSON.stringify(headers));assert.equal(blocked.cookie,undefined);
 }
 const session=await f.request('/api/session');assert.equal(session.status,200);const cookie=session.headers.get('set-cookie');
 assert.match(cookie,/^__Host-mira_session=/);assert.match(cookie,/HttpOnly; SameSite=Strict/);assert.match(cookie,/; Secure$/);
 const auth={cookie:cookie.split(';')[0],csrf:(await session.json()).csrf};assert.ok(auth.csrf);
 const repeat=await f.request('/api/session',{auth});assert.equal(repeat.headers.get('set-cookie'),null);assert.equal((await repeat.json()).csrf,auth.csrf);
 const data={clientRequestId:'private-network',message:'without pairing',revision:1};
 assert.equal((await f.request('/api/messages',{auth,data,headers:{'X-Mira-CSRF':'wrong'}})).status,403);
 assert.equal((await f.request('/api/messages',{auth,data,headers:{Origin:'https://evil.invalid'}})).status,403);
 const sent=await f.request('/api/messages',{auth,data});assert.equal(sent.status,202);const item=await sent.json();await f.service.waitForIdle();assert.equal(f.service.inbox.get(item.id).state,'answered');
 await f.restartWeb();assert.equal((await f.request('/api/state',{auth})).status,401);
 const reconnect=await f.request('/api/session');assert.equal(reconnect.status,200);
 const fresh={cookie:reconnect.headers.get('set-cookie').split(';')[0],csrf:(await reconnect.json()).csrf};
 assert.equal((await f.request('/api/state',{auth:fresh})).status,200);assert.equal(f.faux.state.callCount,1);
});

test('unknown web access mode never silently disables pairing',async()=>{
 await assert.rejects(serveMainWeb({accessMode:'disabled'}),/invalid-web-access-mode/);
});


test('trash API enforces session and CSRF, lists separately and restores without model calls',async t=>{
 const f=await fixture(t),web=await serveMainWeb({service:f.service,workId:'work',conversationId:'chat',accessCode:f.accessCode,port:0,conversations:true});
 t.after(()=>web.close());const request=(path,data,auth)=>fetch(web.localOrigin+path,{method:data?'POST':'GET',headers:{Origin:web.origin,'Content-Type':'application/json',...auth},body:data?JSON.stringify(data):undefined});
 const login=await request('/api/login',{code:f.accessCode}),auth={Cookie:login.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await login.json()).csrf};
 const chat=f.service.createConversation('trash-http-test'),data={conversationId:chat.id,trashed:true};
 assert.equal((await request('/api/conversations/trash',data)).status,401);
 assert.equal((await request('/api/conversations/trash',data,{...auth,'X-Mira-CSRF':'wrong'})).status,403);
 assert.equal((await request('/api/conversations/trash',data,auth)).status,200);
 const visible=await (await request('/api/conversations',null,auth)).json(),trash=await (await request('/api/conversations?trash=true',null,auth)).json();
 assert.equal(visible.items.some(x=>x.id===chat.id),false);assert.equal(trash.items[0].id,chat.id);
 assert.equal((await request('/api/conversations/trash',{...data,trashed:false},auth)).status,200);
 assert.equal(f.service.inbox.conversation(chat.id).workId,chat.workId);assert.equal(f.faux.state.callCount,0);
});


test('rename API enforces session, CSRF, payload and stale-title checks without inference',async t=>{
 const f=await fixture(t),web=await serveMainWeb({service:f.service,workId:'work',conversationId:'chat',accessCode:f.accessCode,port:0,conversations:true});
 t.after(()=>web.close());const request=(path,data,auth)=>fetch(web.localOrigin+path,{method:data?'POST':'GET',headers:{Origin:web.origin,'Content-Type':'application/json',...auth},body:data?JSON.stringify(data):undefined});
 const login=await request('/api/login',{code:f.accessCode}),auth={Cookie:login.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await login.json()).csrf};
 const chat=f.service.createConversation('rename-http-test'),data={conversationId:chat.id,title:'旅行清單',expectedTitle:chat.title};
 assert.equal((await request('/api/conversations/rename',data)).status,401);
 assert.equal((await request('/api/conversations/rename',data,{...auth,'X-Mira-CSRF':'wrong'})).status,403);
 assert.equal((await request('/api/conversations/rename',{...data,extra:true},auth)).status,400);
 assert.equal((await request('/api/conversations/rename',{...data,title:' '},auth)).status,400);
 assert.equal((await request('/api/conversations/rename',data,auth)).status,200);
 assert.equal((await request('/api/conversations/rename',data,auth)).status,200);
 const conflict=await request('/api/conversations/rename',{...data,title:'stale'},auth);assert.equal(conflict.status,409);assert.deepEqual(await conflict.json(),{error:'conversation-title-changed',currentTitle:'旅行清單'});
 const listed=await (await request('/api/conversations',null,auth)).json();assert.equal(listed.items[0].title,'旅行清單');
 assert.equal(f.service.inbox.conversation(chat.id).workId,chat.workId);assert.equal(f.faux.state.callCount,0);
});

test('catalogue search, pin and historical input endpoints preserve authentication and never execute Main',async t=>{
 const f=await fixture(t),web=await serveMainWeb({service:f.service,workId:'work',conversationId:'chat',accessCode:f.accessCode,port:0,conversations:true});
 t.after(()=>web.close());const request=(path,data,auth)=>fetch(web.localOrigin+path,{method:data?'POST':'GET',headers:{Origin:web.origin,'Content-Type':'application/json',...auth},body:data?JSON.stringify(data):undefined});
 const login=await request('/api/login',{code:f.accessCode}),auth={Cookie:login.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await login.json()).csrf};
 const chat=f.service.createConversation('search-http'),other=f.service.createConversation('other-http');
 const item=f.service.inbox.submit({conversationId:chat.id,clientRequestId:'old',binding:{workId:chat.workId,revision:1},message:'body needle'});
 f.service.inbox.settle(f.service.inbox.claimNext('offline'),{state:'answered',message:'answer needle',evidence:[]});
 const data={conversationId:chat.id,pinned:true};
 assert.equal((await request('/api/conversations/pin',data)).status,401);
 assert.equal((await request('/api/conversations/pin',data,{...auth,'X-Mira-CSRF':'wrong'})).status,403);
 assert.equal((await request('/api/conversations/pin',{...data,pinned:'yes'},auth)).status,400);
 assert.equal((await request('/api/conversations/pin',data,auth)).status,200);
 assert.equal((await request('/api/conversations?q=needle')).status,401);
 const page=await(await request('/api/conversations?q=needle',null,auth)).json();assert.equal(page.items[0].id,chat.id);assert.equal(page.items[0].pinned,true);
 const path='/api/conversations/input?conversation='+chat.id+'&id='+item.id;
 assert.equal((await request(path)).status,401);const result=await(await request(path,null,auth)).json();assert.equal(result.answer,'answer needle');assert.equal(result.revision,1);
 assert.equal((await request('/api/conversations/input?conversation='+other.id+'&id='+item.id,null,auth)).status,404);
 assert.equal((await request('/api/conversations?q='+encodeURIComponent('x'.repeat(201)),null,auth)).status,400);
 assert.equal(f.faux.state.callCount,0);
});


test('NUL input returns a clear client error without model execution',async t=>{
 const f=await fixture(t),auth=await f.login(),r=await f.request('/api/messages',{auth,data:{clientRequestId:'nul-rejected',revision:1,message:'甲\0乙'}});
 assert.equal(r.status,400);assert.deepEqual(await r.json(),{error:'input-contains-nul'});assert.equal(f.faux.state.callCount,0);
});

test('personal routes: the owner edits and deletes memory, reads Mira\'s diary and undoes one style change',async t=>{
  const {MiraDiary,diaryFile}=await import('../src/runtime/main/mira-diary.ts');
  const f=await fixture(t,undefined,'personal'),access={scopes:['user:owner'],dataClasses:['private']};
  const store=new ContextMemory(f.config.memory.file),diary=new MiraDiary(diaryFile(f.config.memory.file));
  f.cleanup.push(()=>{store.close();diary.close();});
  store.write('create',{id:'tea',expectedVersion:0,scope:'user:owner',kind:'preference',title:'喜歡紅茶',statement:'我喜歡紅茶',
    conditions:'依你說的原話',topics:[],origin:'user-statement',status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:synthetic',hash:digest('x'),quote:'我喜歡紅茶'},reason:'偏好'},access);
  diary.write('op-1','c1','今天聊到紅茶，他好像很開心。');
  diary.adjust('op-2','c1',{note:'回覆開頭偶爾說「嗯嗯」',reason:'他常這樣說'});
  for(const [path,data] of [['/api/diary'],['/api/style/revert',{changeId:1}],['/api/memory/edit',{id:'tea',version:1,statement:'我喜歡烏龍'}]])
    assert.equal((await f.request(path,{data})).status,401);
  const auth=await f.login(),post=(path,data)=>f.request(path,{auth,data});
  const self=await (await f.request('/api/diary',{auth})).json();
  assert.equal(self.enabled,true);assert.deepEqual(self.entries.map(e=>e.text),['今天聊到紅茶，他好像很開心。']);
  assert.deepEqual(self.notes.map(n=>n.text),['回覆開頭偶爾說「嗯嗯」']);
  for(const bad of [{},{changeId:'1'},{changeId:0},{changeId:1,extra:true}])assert.equal((await post('/api/style/revert',bad)).status,400);
  assert.deepEqual(await (await post('/api/style/revert',{changeId:1})).json(),{reverted:true});
  assert.deepEqual(await (await post('/api/style/revert',{changeId:1})).json(),{reverted:false,reason:'already-reverted'});
  assert.deepEqual((await (await f.request('/api/diary',{auth})).json()).notes,[]);
  assert.equal((await post('/api/memory/edit',{id:'tea',version:1})).status,400);
  const edited=await (await post('/api/memory/edit',{id:'tea',version:1,statement:'我喜歡烏龍'})).json();
  assert.deepEqual(edited,{ok:true,id:'tea',version:2});
  assert.equal(store.get('tea',access).statement,'我喜歡烏龍');
  assert.notEqual((await post('/api/memory/edit',{id:'tea',version:1,statement:'舊版上的修改'})).status,200);
  assert.equal((await post('/api/memory/delete',{id:'tea',version:2})).status,200);
  assert.throws(()=>store.get('tea',access),/memory-not-in-scope/);
});

test('ordinary memory has no diary',async t=>{
  const f=await fixture(t,undefined,true),auth=await f.login();
  assert.deepEqual(await (await f.request('/api/diary',{auth})).json(),{enabled:false});
});

test('「當作沒完成，繼續」 records the call as unfinished, never resends it, and waits while Mira is working',async t=>{
 const f=await fixture(t),auth=await f.login(),seen=[];
 f.service.reconcile=async(...args)=>{seen.push(args);};
 assert.equal((await f.request('/api/reconcile',{auth,data:{callId:'main-x:1:request:1:0',extra:1}})).status,400);
 assert.equal((await f.request('/api/reconcile',{auth,data:{callId:'main-x:1:request:1:0'}})).status,200);
 assert.equal(seen.length,1);const [workId,target,callId,decision]=seen[0];
 assert.equal(workId,'work');assert.equal(target,'main');assert.equal(callId,'main-x:1:request:1:0');
 assert.equal(decision.outcome,'sent-unknown');assert.equal(decision.executionStopped,true);
 assert.equal((await f.request('/api/reconcile',{auth,data:{callId:'agy-1',target:'worker'}})).status,200);assert.equal(seen[1][1],'worker');
 assert.equal((await f.request('/api/reconcile',{auth,data:{callId:'agy-1',target:'other'}})).status,400);seen.length=1;
 Object.defineProperty(f.service,'activeWorkCount',{get:()=>1});
 assert.equal((await f.request('/api/reconcile',{auth,data:{callId:'main-x:1:request:1:0'}})).status,409);
 assert.equal(seen.length,1);assert.equal(f.faux.state.callCount,0);
});
