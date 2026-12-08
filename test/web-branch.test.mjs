import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
const finish=message=>fauxAssistantMessage(message);
async function fixture(t,{unknown=false}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-web-branch-')),faux=fauxProvider({api:'branch-web-test',tokensPerSecond:Infinity});
  faux.setResponses(unknown?[fauxAssistantMessage('',{stopReason:'error'})]:['original','branch','rerun'].map(finish));
  const models=createModels();models.setProvider(faux.provider);
  const options={directory:root,models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,
    grant:{id:'shared',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:8}};
  const service=new MainService({inboxFile:join(root,'inbox.sqlite'),openWork:workId=>openMain({...options,workId})});
  const web=await serveMainWeb({service,workId:'root',conversationId:'source',conversations:true,accessCode:'a'.repeat(43),port:0});
  t.after(async()=>{await web.close();await service.close();rmSync(root,{recursive:true,force:true});});
  let cookie,csrf;
  const request=(path,data,auth=true)=>fetch(web.localOrigin+'/api/'+path,{method:data===undefined?'GET':'POST',
    headers:{Origin:web.origin,'Content-Type':'application/json',...(auth?{Cookie:cookie??'','X-Mira-CSRF':csrf??''}:{})},body:data===undefined?undefined:JSON.stringify(data)});
  const login=await request('login',{code:'a'.repeat(43)},false);cookie=login.headers.get('set-cookie').split(';')[0];csrf=(await login.json()).csrf;
  return {service,faux,request,async original(){const response=await request('messages',{clientRequestId:'first',message:'Write the summary; keep the source attribution.',revision:1});assert.equal(response.status,202);const row=await response.json();await service.waitForIdle();return service.inbox.get(row.id);}};
}
test('HTTP branch preview/create/send/replay and explicit rerun keep one durable identity',async t=>{
  const f=await fixture(t),source=await f.original();
  const page=await (await f.request('conversations/branch-selection?cutoff='+source.id)).json();
  assert.equal(page.items[0].message,source.message);assert.equal(page.nextAfter,null);assert.equal(page.items[0].outcome,undefined);
  assert.equal((await f.request('conversations/branch',undefined,false)).status,401);
  const intent={clientRequestId:'branch-request',cutoffRequestId:source.id,carriedRequestIds:[source.id]};
  assert.equal((await f.request('conversations/branch',{...intent,executionGate:{sources:[]}})).status,400);
  const created=await f.request('conversations/branch',intent);assert.equal(created.status,201);
  const {conversation,branch}=await created.json(),scope='?conversation='+conversation.id;
  assert.equal(f.faux.state.callCount,1);
  const retry=await (await f.request('conversations/branch',intent)).json();assert.equal(retry.conversation.id,conversation.id);
  assert.equal((await f.request('conversations/branch',{...intent,carriedRequestIds:['elsewhere']})).status,409);
  assert.equal((await (await f.request('conversations/branch'+scope)).json()).branch.draftText,branch.draftText);
  const send={clientRequestId:'branch-first',message:branch.draftText,revision:1};
  assert.equal((await f.request('messages'+scope,{...send,executionGate:{}})).status,400);
  const accepted=await f.request('messages'+scope,send);assert.equal(accepted.status,202);const input=await accepted.json();await f.service.waitForIdle();
  const replay=await f.request('messages'+scope,send);assert.equal((await replay.json()).id,input.id);assert.equal(f.faux.state.callCount,2);
  const draft=await (await f.request('conversations/branch'+scope)).json();
  assert.equal(draft.branch.activatedRequestId,input.id);assert.equal(Object.hasOwn(draft.branch,'activation'),false);
  assert.ok(f.service.inbox.branch(conversation.id).activation.actions.length>0,'the authoritative receipt is retained');
  const state=await (await f.request('state'+scope)).json();
  const redo={clientRequestId:'redo',message:'Please redo only the summary.',revision:state.revision,rerunOf:input.id};
  const rerun=await f.request('messages'+scope,redo);assert.equal(rerun.status,202);const row=await rerun.json();assert.equal(row.rerunOf,input.id);
  await f.service.waitForIdle();assert.equal(f.faux.state.callCount,3);
  assert.equal((await (await f.request('messages'+scope,redo)).json()).id,row.id);assert.equal(f.faux.state.callCount,3);
  assert.equal((await f.request('messages'+scope,{...redo,rerunOf:undefined})).status,409);
});
test('HTTP unknown-source refusal returns an actionable conflict and keeps draft unsent',async t=>{
  const f=await fixture(t,{unknown:true}),source=await f.original();
  const {conversation,branch}=await (await f.request('conversations/branch',{clientRequestId:'branch',cutoffRequestId:source.id,carriedRequestIds:[source.id]})).json();
  const result=await f.request('messages?conversation='+conversation.id,{clientRequestId:'send',message:branch.draftText,revision:1});
  assert.equal(result.status,409);assert.equal((await result.json()).error,'branch-source-unsettled');
  assert.equal(f.service.branchDraft(conversation.id).activatedRequestId,null);assert.equal(f.faux.state.callCount,1);
});
test('selection pages retain earlier requirements without truncating source text or including answers',async t=>{
  const f=await fixture(t);let last;
  for(let n=0;n<28;n++)last=f.service.inbox.submit({conversationId:'source',clientRequestId:'text-'+n,binding:{workId:'root',revision:1},message:'Requirement '+n+'\n'+('long text '.repeat(n))});
  const first=await (await f.request('conversations/branch-selection?cutoff='+last.id)).json();assert.equal(first.items.length,25);
  const second=await (await f.request('conversations/branch-selection?cutoff='+last.id+'&after='+first.nextAfter)).json();
  assert.equal(second.items.length,3);assert.equal(second.nextAfter,null);assert.equal(second.items.at(-1).message,last.message);assert.equal(f.faux.state.callCount,0);
});
