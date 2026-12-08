import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
const finish=()=>fauxAssistantMessage('done');

test('conversation creation is idempotent across reopen, binding is fixed and cursor pages do not overlap',t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-conversations-')),file=join(root,'inbox.sqlite');let db=new ServiceInbox(file);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.submit({conversationId:'legacy',clientRequestId:'old',binding:{workId:'work',revision:1},message:'既有工作'});
  assert.throws(()=>db.registerConversation('legacy','wrong'),/binding-conflict/);
  assert.equal(db.registerConversation('legacy','work').title,'既有工作');const first=db.createConversation('retry');
  db.close();db=new ServiceInbox(file);assert.deepEqual(db.createConversation('retry'),first);
  assert.throws(()=>db.registerConversation('legacy','other'),/binding-conflict/);
  assert.throws(()=>db.submit({conversationId:first.id,clientRequestId:'one',binding:{workId:'wrong',revision:1},message:'bad'}),/binding-conflict/);
  for(let i=0;i<34;i++)db.createConversation('new-'+i);
  const a=db.conversations(),b=db.conversations(a.nextBefore);assert.equal(a.items.length,30);assert.equal(b.items.length,6);assert.equal(b.nextBefore,null);
  assert.equal(new Set([...a.items,...b.items].map(item=>item.id)).size,36);
  db.submit({conversationId:first.id,clientRequestId:'one',binding:{workId:first.workId,revision:1},message:'  論文\n整理  '});
  assert.equal(db.conversation(first.id).title,'論文 整理');assert.equal(db.createConversation('retry').id,first.id);
  assert.throws(()=>db.conversations(0),/invalid-conversation-cursor/);
});

test('web conversations isolate histories while new chats retain the same grant and cumulative limit across restart',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-conversation-web-'));const contexts=[];
  const faux=fauxProvider({api:'multi-chat',tokensPerSecond:Infinity});faux.setResponses(Array.from({length:3},()=>c=>{contexts.push(JSON.stringify(c));return finish();}));
  const models=createModels();models.setProvider(faux.provider);
  let entered,release,calls=0;const started=new Promise(resolve=>entered=resolve),held=new Promise(resolve=>release=resolve);
  const options={directory:root,models,sources:[],authorize:async()=>{if(++calls===1){entered();await held;}return {apiKey:'synthetic'};},grant:{id:'shared',provider:'faux',model:'faux-1',maxCalls:2,expiresAt:Date.now()+60000}};
  let service,web;const start=async()=>{service=new MainService({inboxFile:join(root,'service.sqlite'),maxActiveWorks:1,openWork:workId=>{
    if(!service.inbox.hasConversationWork(workId))throw Error('work-not-allowed');return openMain({...options,workId,isolatedConversationStorage:workId!=='original'});}});
    web=await serveMainWeb({service,workId:'original',conversationId:'chat-original',conversations:true,accessCode:'synthetic-only-abcdefghijklmnopqrstuvwxyz0123456789',port:0});};
  await start();t.after(async()=>{release();await web.close();await service.close();rmSync(root,{recursive:true,force:true});});
  const login=async()=>{const response=await fetch(web.origin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:'synthetic-only-abcdefghijklmnopqrstuvwxyz0123456789'})});
    return {Cookie:response.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await response.json()).csrf};};
  let auth=await login();const request=(path,data)=>fetch(web.origin+path,{method:data?'POST':'GET',headers:{...auth,Origin:web.origin,'Content-Type':'application/json'},body:data?JSON.stringify(data):undefined});
  for(const extra of [{project:{id:'outside',profileHash:'a'.repeat(64)}},{workspace:{root:'C:/outside'}}]){
    const response=await request('/api/conversations',{clientRequestId:'unsupported-project',...extra});
    assert.equal(response.status,400);assert.equal((await response.json()).error,'conversation-project-selection-unavailable');
  }
  assert.equal((await request('/api/conversations',{clientRequestId:'unsupported-project',projectId:'outside'})).status,404);
  assert.equal(service.inbox.conversations().items.length,1);
  const created=await (await request('/api/conversations',{clientRequestId:'new-one'})).json();
  assert.equal((await (await request('/api/conversations',{clientRequestId:'new-one'})).json()).id,created.id);
  const send=async(chat,id,message)=>{const res=await request('/api/messages?conversation='+chat,{clientRequestId:id,message,revision:1});assert.equal(res.status,202);const item=await res.json();await service.waitForIdle();return service.inbox.get(item.id);};
  const first=await (await request('/api/messages?conversation=chat-original',{clientRequestId:'one',message:'original-private-marker',revision:1})).json();await started;
  await service.status(created.workId);
  const waitingResponse=await request('/api/state?conversation='+created.id),waitingState=await waitingResponse.json();
  assert.equal(waitingResponse.status,200,JSON.stringify(waitingState));assert.equal(waitingState.calls[0].state,'pending');
  const second=await (await request('/api/messages?conversation='+created.id,{clientRequestId:'one',message:'different-chat-marker',revision:1})).json();
  assert.equal(service.inbox.get(second.id).state,'queued');
  await request('/api/stop?conversation='+created.id,{});assert.equal(service.inbox.get(first.id).state,'running');
  await request('/api/resume?conversation='+created.id,{});release();await service.waitForIdle();
  assert.equal(service.inbox.get(first.id).state,'answered');assert.equal(service.inbox.get(second.id).state,'answered');
  assert.equal(contexts.length,2);assert.doesNotMatch(contexts[1],/original-private-marker/);
  const state=await (await request('/api/state?conversation='+created.id)).json();assert.equal(state.inputs.length,1);assert.equal(state.inputs[0].message,'different-chat-marker');
  assert.equal(state.calls.length,2);assert.equal((await request('/api/state?conversation=unknown')).status,404);
  await web.close();await service.close();await start();auth=await login();
  assert.equal((await (await request('/api/conversations')).json()).items.length,2);
  // The list says when each conversation began (its first recorded message), read from rows written before the restart.
  for(const path of ['/api/conversations','/api/conversations?q='])for(const chat of (await (await request(path)).json()).items)
    assert.ok(Number.isSafeInteger(chat.startedAt)&&chat.startedAt<=Date.now(),path+' '+chat.id);
  assert.equal((await send(created.id,'one','different-chat-marker')).state,'answered');assert.equal(contexts.length,2);
  const third=await (await request('/api/conversations',{clientRequestId:'new-two'})).json();
  assert.equal((await (await request('/api/conversations')).json()).items.find(chat=>chat.id===third.id).startedAt,undefined,'an empty conversation has no start time');
  // Unused conversations are marked so the page can leave them out; a named one is kept, and the first message unmarks.
  const named=await (await request('/api/conversations',{clientRequestId:'new-three'})).json();
  assert.equal((await request('/api/conversations/rename',{conversationId:named.id,title:'先取好名字',expectedTitle:named.title})).status,200);
  const marks=async()=>Object.fromEntries((await (await request('/api/conversations?q=')).json()).items.map(chat=>[chat.id,chat.blank===true]));
  assert.deepEqual(await marks(),{[third.id]:true,[named.id]:false,[created.id]:false,[(await (await request('/api/conversations')).json()).items.at(-1).id]:false});
  assert.equal((await send(third.id,'one','must-not-reset-budget')).state,'blocked');assert.equal(contexts.length,2);
  assert.equal((await marks())[third.id],false,'a sent message, even a blocked one, makes it a real conversation');
});
