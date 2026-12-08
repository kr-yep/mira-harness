import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openServiceHost} from '../scripts/service.mjs';
import {loadMainHost} from '../src/runtime/host/main-host.mjs';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='Destination completed',state='answered')=>fauxAssistantMessage(message);
const route=()=>call('route_project',{projectId:'b',selfContained:true});
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-main-project-route-')),path=join(root,'host.json');
  const faux=fauxProvider({api:'project-route',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  for(const id of ['a','b']){mkdirSync(join(root,id));writeFileSync(join(root,id,'note.txt'),id+' private project content');}
  const config={directory:'state',workId:'default',piCli:'missing.js',sources:[],
    grant:{id:'shared',provider:'openai-codex',model:'gpt-6-sol',maxCalls:20,expiresAt:Date.now()+120000},
    projects:['a','b'].map(id=>({id,title:'Project '+id,sources:[],workspace:{root:id,execution:'trusted-local',files:['note.txt'],writablePaths:['note.txt'],
      checks:[{id:'check',description:'fixture',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]}}))};
  writeFileSync(path,JSON.stringify(config));let session,web,authorize=async()=>({apiKey:'synthetic'});
  const loader=async(...args)=>{const host=await loadMainHost(...args);Object.assign(host.options,{models,authorize:signal=>authorize(signal),
    grant:{...host.options.grant,provider:'faux',model:'faux-1'}});return host;};
  const close=async()=>{await web?.close();web=undefined;await session?.service.close();};
  t.after(async()=>{await close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-project-route-'));rmSync(root,{recursive:true,force:true});});
  return {root,path,faux,config,get session(){return session;},setAuthorize(fn){authorize=fn;},
    async start(){session=await openServiceHost(path,undefined,{loader});return session;},close,
    async http(){web=await serveMainWeb({...session,port:0,accessCode:'test-project-route-access-012345678901234567890'});
      const r=await fetch(web.origin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:'test-project-route-access-012345678901234567890'})});
      const auth={Cookie:r.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await r.json()).csrf};
      return (path,data)=>fetch(web.origin+path,{method:data?'POST':'GET',headers:{...auth,Origin:web.origin,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});}
  };
}
test('Main chooses a project through actual HTTP/service/Durable; one scheduler slot executes destination and restart does not resend',async t=>{
  const f=fixture(t),s=await f.start(),http=await f.http();
  const message='  Work in project B.\r\nRead its note and report it.  ';
  f.faux.setResponses([c=>{assert.match(JSON.stringify(c),/Project b/);return route();},c=>{
    assert.match(JSON.stringify(c),/Work in project B/);return call('read_files',{paths:['note.txt']});},c=>{
    const context=JSON.stringify(c);assert.match(context,/b private project content/);assert.doesNotMatch(context,/a private project content/);return finish();}]);
  const response=await http('/api/messages',{clientRequestId:'first',message,revision:1});assert.equal(response.status,202);
  const source=await response.json();await s.service.waitForIdle();
  const saved=s.service.inbox.get(source.id);assert.equal(saved.state,'routed');assert.equal(saved.outcome,undefined);
  const target=s.service.inbox.get(saved.route.requestId);assert.equal(target.message,message);assert.equal(target.state,'answered');
  const state=await (await http('/api/state')).json();assert.equal(state.routes[0].state,'answered');assert.equal(state.routes[0].project.title,'Project b');
  assert.equal(state.routes[0].outcome.message,'Destination completed');assert.equal(f.faux.state.callCount,3);
  await f.close();const next=await f.start();await next.service.recover();next.service.wake();await next.service.waitForIdle();
  assert.equal(f.faux.state.callCount,3);assert.equal(next.service.inbox.get(source.id).route.requestId,target.id);
  await next.service.submit(next.conversationId,'first',next.workId,message,1);await next.service.waitForIdle();assert.equal(f.faux.state.callCount,3);
});
test('forwarded request cannot bounce to another project and a written file blocks routing',async t=>{
  const f=fixture(t),s=await f.start();
  f.faux.setResponses([route,()=>call('route_project',{projectId:'a',selfContained:true}),c=>{
    assert.match(JSON.stringify(c),/project-routing-unavailable-for-input/);return finish('Destination needs clarification','answered');}]);
  const item=await s.service.submit(s.conversationId,'bounce',s.workId,'Do B work');await s.service.waitForIdle();
  const target=s.service.inbox.get(s.service.inbox.get(item.id).route.requestId);assert.equal(target.state,'answered');
  assert.equal(s.service.inbox.conversations().items.length,2);
  const chat=s.service.createConversation('source-a','a');
  f.faux.setResponses([()=>call('read_files',{paths:['note.txt']}),c=>{
    return call('write_files',{files:[{path:'note.txt',content:'written'}]});},c=>{
    assert.deepEqual(JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text).written,['note.txt']);return route();},c=>{
    assert.match(JSON.stringify(c),/project-route-after-effects/);return finish('Kept in original work','answered');}]);
  const written=await s.service.submit(chat.id,'written',chat.workId,'Edit this project then move');await s.service.waitForIdle();
  assert.equal(s.service.inbox.get(written.id).state,'answered');assert.equal(s.service.inbox.get(written.id).route,undefined);
  assert.equal(readFileSync(join(f.root,'a','note.txt'),'utf8'),'written');
});
test('a persisted Main decision recovers an interrupted inbox handoff without a second model call',async t=>{
  const f=fixture(t),s=await f.start();f.faux.setResponses([route,()=>finish()]);
  const original=s.service.inbox.settleProjectRoute.bind(s.service.inbox);s.service.inbox.settleProjectRoute=()=>{throw Error('injected-storage-failure');};
  const item=await s.service.submit(s.conversationId,'recover',s.workId,'Do project B work');
  await assert.rejects(s.service.waitForIdle(),/injected-storage-failure/);
  assert.equal(s.service.inbox.get(item.id).state,'running');assert.equal(f.faux.state.callCount,1);
  s.service.inbox.settleProjectRoute=original;await f.close();const next=await f.start();
  assert.deepEqual((await next.service.recover()).recovered,[item.id]);assert.equal(f.faux.state.callCount,1);
  next.service.wake();await next.service.waitForIdle();assert.equal(f.faux.state.callCount,2);
  const routeId=next.service.inbox.get(item.id).route.requestId;
  await next.service.recover();next.service.wake();await next.service.waitForIdle();assert.equal(f.faux.state.callCount,2);
  assert.equal(next.service.inbox.get(routeId).state,'answered');
});
test('project routing consumes the shared grant and destination failure is visible without budget reset',async t=>{
  const f=fixture(t);f.config.grant.maxCalls=1;writeFileSync(f.path,JSON.stringify(f.config));
  const s=await f.start();f.faux.setResponses([route,()=>finish()]);
  const item=await s.service.submit(s.conversationId,'cap',s.workId,'Do B work');await s.service.waitForIdle();
  const source=s.service.inbox.get(item.id),target=s.service.inbox.get(source.route.requestId);
  assert.equal(source.state,'routed');assert.equal(target.state,'blocked');assert.equal(f.faux.state.callCount,1);
  assert.equal(s.service.routes(s.workId)[0].state,'blocked');
  assert.equal((await s.service.status(s.workId)).main.calls.length,1);
});
async function holdDestination(f){
  let entered;const started=new Promise(resolve=>entered=resolve);let calls=0,hold=true;
  f.setAuthorize(signal=>{if(++calls===1||!hold)return Promise.resolve({apiKey:'synthetic'});
    entered();return new Promise((resolve,reject)=>{const abort=()=>reject(Error('cancelled admission'));
      signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});});
  return {started,release(){hold=false;}};
}
test('stopping the source cancels active destination admission and retains its stop across restart',async t=>{
  const f=fixture(t),s=await f.start(),hold=await holdDestination(f);f.faux.setResponses([route,()=>finish()]);
  const item=await s.service.submit(s.conversationId,'stop',s.workId,'Do project B work');await hold.started;
  const target=s.service.inbox.get(s.service.inbox.get(item.id).route.requestId);await s.service.stopWork(s.workId);
  assert.equal(s.service.inbox.get(target.id).state,'blocked');assert.equal(s.service.inbox.isPaused(target.binding.workId),true);
  assert.equal(f.faux.state.callCount,1);hold.release();await f.close();const next=await f.start();next.service.wake();await next.service.waitForIdle();
  assert.equal(f.faux.state.callCount,1);assert.equal(next.service.inbox.isPaused(target.binding.workId),true);
});
test('source correction invalidates active destination revision and leaves it paused; a later request is independent',async t=>{
  const f=fixture(t),s=await f.start(),hold=await holdDestination(f);f.faux.setResponses([route,()=>finish()]);
  const item=await s.service.submit(s.conversationId,'amend',s.workId,'Do project B work');await hold.started;
  const target=s.service.inbox.get(s.service.inbox.get(item.id).route.requestId);
  const revised=await s.service.amend(s.workId,1);assert.equal(revised.revision,2);
  assert.equal((await s.service.status(target.binding.workId)).main.binding.revision,2);
  assert.equal(s.service.inbox.isPaused(target.binding.workId),true);assert.equal(s.service.inbox.get(target.id).state,'blocked');
  hold.release();const followup=await s.service.submit(s.conversationId,'new',s.workId,'Cancel the previous work; answer here.',2);
  await s.service.waitForIdle();assert.equal(s.service.inbox.get(followup.id).state,'answered');assert.equal(f.faux.state.callCount,2);
});

test('selected prior user requirements cross projects with exact provenance; unrelated turns and assistant claims stay out',async t=>{
  const f=fixture(t),s=await f.start();f.faux.setResponses([()=>finish('ASSISTANT_CLAIM_NOT_USER_PERMISSION'),()=>finish('Acknowledged')]);
  const original='  Keep keyboard navigation.\r\nPreserve the amber label.  ';
  const prior=await s.service.submit(s.conversationId,'prior',s.workId,original);await s.service.waitForIdle();
  await s.service.submit(s.conversationId,'unrelated',s.workId,'UNRELATED_PERSONAL_NOTE');await s.service.waitForIdle();
  let contextId;
  f.faux.setResponses([()=>call('list_route_context',{}),c=>{
    const packet=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
    assert.ok(packet.items.some(t=>t.requestId===prior.id));
    return call('route_project',{projectId:'b',selfContained:false,contextSources:[{revision:1,requestId:prior.id}]});},c=>{
    const encoded=JSON.stringify(c);assert.match(encoded,/Keep keyboard navigation/);assert.match(encoded,/Preserve the amber label/);
    assert.doesNotMatch(encoded,/UNRELATED_PERSONAL_NOTE|ASSISTANT_CLAIM_NOT_USER_PERMISSION/);
    const text=c.systemPrompt??JSON.stringify(c);contextId=/route-context-[a-f0-9]{64}/.exec(typeof text==='string'?text:JSON.stringify(text))?.[0];
    assert.ok(contextId);return fauxAssistantMessage('Applied original requirements to B');}]);
  const item=await s.service.submit(s.conversationId,'route-with-context',s.workId,'Use those requirements for project B.');await s.service.waitForIdle();
  const parent=s.service.inbox.get(item.id),target=s.service.inbox.get(parent.route.requestId);
  assert.equal(target.state,'answered');assert.equal(parent.route.contextId,contextId);
  const state=(await s.service.status(target.binding.workId)).main.routedContext;
  assert.equal(state.status,'current');assert.equal(state.turns.length,1);assert.equal(state.turns[0].text,original);
  assert.equal(state.turns[0].requestId,prior.id);assert.equal(state.turns[0].hash,digest(original));
  const http=await f.http(),web=await (await http('/api/state?conversation='+target.conversationId)).json();
  assert.equal(web.routedContext.sourceConversationId,s.conversationId);assert.equal(web.routedContext.turns[0].text,original);
  const calls=f.faux.state.callCount;await f.close();const next=await f.start();
  assert.equal((await next.service.status(target.binding.workId)).main.routedContext.turns[0].text,original);
  next.service.wake();await next.service.waitForIdle();assert.equal(f.faux.state.callCount,calls);
});

test('recipient withdrawal removes the routed section as well as local history, survives restart and preserves new direct input',async t=>{
  const f=fixture(t),access={file:'recipient-memory.sqlite',scopes:['recipient'],dataClasses:['private']};
  f.config.projects.find(p=>p.id==='b').memory=access;writeFileSync(f.path,JSON.stringify(f.config));
  const s=await f.start(),memory=new ContextMemory(join(f.root,access.file));let record;
  const settle=s.service.inbox.settleProjectRoute.bind(s.service.inbox);
  s.service.inbox.settleProjectRoute=(...args)=>{
    const result=settle(...args),received=result.target;
    record={id:'received-condition',expectedVersion:0,scope:'recipient',kind:'fact',title:'Received condition',statement:received.message,
      conditions:'Fixture',topics:[],origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',
        ref:'main:'+digest(join(f.root,'state'))+':input:conversation:'+received.binding.workId+':1:'+received.id,
        hash:digest(received.message),quote:received.message},reason:'fixture'};
    memory.write('seed',record,access);return result;
  };
  try{
    f.faux.setResponses([()=>finish()]);
    const prior=await s.service.submit(s.conversationId,'prior',s.workId,'RECEIVED_ANCESTOR_CONSTRAINT');await s.service.waitForIdle();
    f.faux.setResponses([()=>call('route_project',{projectId:'b',selfContained:false,contextSources:[{revision:1,requestId:prior.id}]}),()=>finish('RECEIVED_OLD_REPLY')]);
    const item=await s.service.submit(s.conversationId,'to-b',s.workId,'RECEIVED_OLD_INPUT');await s.service.waitForIdle();
    const target=s.service.inbox.get(s.service.inbox.get(item.id).route.requestId);assert.equal(target.state,'answered');
    memory.write('withdraw',{...record,expectedVersion:1,status:'retracted',reason:'Withdraw this received context'},access);
    assert.equal((await s.service.status(target.binding.workId)).main.routedContext.status,'unavailable');
    const before=f.faux.state.callCount;await f.close();const next=await f.start();
    assert.equal((await next.service.status(target.binding.workId)).main.routedContext.status,'unavailable');
    f.faux.setResponses([context=>{
      const text=JSON.stringify(context);assert.doesNotMatch(text,/RECEIVED_ANCESTOR_CONSTRAINT|RECEIVED_OLD_REPLY|RECEIVED_OLD_INPUT/);
      assert.match(text,/NEW_DIRECT_INPUT/);return finish('Confirmed withdrawal','answered');
    }]);
    const current=await next.service.submit(target.conversationId,'after-withdraw',target.binding.workId,'NEW_DIRECT_INPUT: confirm what remains.');await next.service.waitForIdle();
    assert.equal(next.service.inbox.get(current.id).state,'answered');assert.equal(f.faux.state.callCount,before+1);
    assert.equal(next.service.inbox.get(target.id).message,'RECEIVED_OLD_INPUT');
    assert.equal((await next.service.status(target.binding.workId)).main.routedContext.status,'unavailable');
  }finally{memory.close();}
});

test('successive fresh requests can reselect inherited originals and local corrections; restart and ancestor revocation preserve scope',async t=>{
  const f=fixture(t),s=await f.start();
  f.faux.setResponses([()=>finish(),()=>finish()]);
  const original='  ORIGINAL_KEYBOARD_CONSTRAINT\r\nKeep accessible navigation.  ';
  const prior=await s.service.submit(s.conversationId,'original',s.workId,original);await s.service.waitForIdle();
  await s.service.submit(s.conversationId,'private',s.workId,'UNSELECTED_ANCESTOR_PRIVATE');await s.service.waitForIdle();
  f.faux.setResponses([()=>call('route_project',{projectId:'b',selfContained:false,contextSources:[{revision:1,requestId:prior.id}]}),()=>finish('FIRST_REPLY_NOT_USER')]);
  const first=await s.service.submit(s.conversationId,'ab',s.workId,'FIRST_ROUTED_INPUT: use the condition in B.');await s.service.waitForIdle();
  const b=s.service.inbox.get(s.service.inbox.get(first.id).route.requestId);
  f.faux.setResponses([()=>finish('CORRECTION_REPLY_NOT_USER')]);
  const corrected='B_LOCAL_CORRECTION: use green labels.';
  const correction=await s.service.submit(b.conversationId,'correction',b.binding.workId,corrected);await s.service.waitForIdle();
  f.faux.setResponses([()=>call('list_route_context',{}),context=>{
    const list=JSON.parse(context.messages.findLast(m=>m.role==='toolResult').content[0].text);
    const inherited=list.items.find(row=>row.requestId===prior.id);assert.equal(inherited.sourceWorkId,s.workId);
    assert.doesNotMatch(JSON.stringify(list),/UNSELECTED_ANCESTOR_PRIVATE|FIRST_REPLY_NOT_USER|CORRECTION_REPLY_NOT_USER/);
    return call('route_project',{projectId:'a',selfContained:false,contextSources:[
      {revision:1,requestId:correction.id},{revision:inherited.revision,requestId:inherited.requestId,sourceWorkId:inherited.sourceWorkId}]});
  },context=>{
    const text=JSON.stringify(context);assert.match(text,/ORIGINAL_KEYBOARD_CONSTRAINT/);assert.match(text,/B_LOCAL_CORRECTION/);
    assert.doesNotMatch(text,/UNSELECTED_ANCESTOR_PRIVATE|FIRST_ROUTED_INPUT|FIRST_REPLY_NOT_USER|CORRECTION_REPLY_NOT_USER/);
    return finish('MULTIHOP_DELIVERED');
  }]);
  const second=await s.service.submit(b.conversationId,'ba',b.binding.workId,'SECOND_ROUTED_INPUT: apply the corrected requirements in A.');await s.service.waitForIdle();
  const c=s.service.inbox.get(s.service.inbox.get(second.id).route.requestId);assert.equal(c.state,'answered');
  const http=await f.http(),state=await (await http('/api/state?conversation='+c.conversationId)).json();
  assert.equal(state.routedContext.sourceConversationId,b.conversationId);
  assert.deepEqual(state.routedContext.turns.map(x=>[x.sourceConversationId,x.text]),[[s.conversationId,original],[b.conversationId,corrected]]);
  const calls=f.faux.state.callCount;await f.close();const next=await f.start();next.service.wake();await next.service.waitForIdle();
  assert.equal(f.faux.state.callCount,calls);assert.equal((await next.service.status(c.binding.workId)).main.routedContext.status,'current');
  await next.service.amend(s.workId,1);
  assert.equal((await next.service.status(c.binding.workId)).main.routedContext.status,'unavailable');
  f.faux.setResponses([context=>{
    return finish('Please confirm the current conditions.','answered');
  }]);
  const followup=await next.service.submit(c.conversationId,'after-ancestor-correction',c.binding.workId,'What conditions apply now?');await next.service.waitForIdle();
  assert.equal(next.service.inbox.get(followup.id).state,'answered');assert.equal(f.faux.state.callCount,calls+1);
  assert.equal(next.service.inbox.get(c.id).message,'SECOND_ROUTED_INPUT: apply the corrected requirements in A.');
});
