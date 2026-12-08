import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainService} from '../src/runtime/main/main-service.ts';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {openServiceHost} from '../scripts/service.mjs';
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=message=>fauxAssistantMessage(message);
const selection=file=>({uploadId:file.uploadId,sha256:file.sha256});
function fixture(t,{ignore=false,enabled=true}={}){
 const root=mkdtempSync(join(tmpdir(),'mira-service-input-')),models=createModels(),faux=fauxProvider({api:'service-input',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 let auth=0,service;const policy={maxBytes:65536,allowedExtensions:['.md','.txt']};
 const mainOptions={directory:root,workId:'work',models,sources:[],authorize:async()=>{auth++;return {apiKey:'fixture'};},grant:{id:'test',provider:'faux',model:'faux-1',maxCalls:30,expiresAt:Date.now()+120000}};
 const options={inboxFile:join(root,'service.sqlite'),...(enabled?{inputFiles:{directory:root,policy}}:{}),
  openWork:(workId,input)=>openMain({...mainOptions,workId,...(!ignore&&input?input:{})})};
 const create=()=>{service=new MainService(options);service.inbox.registerConversation('chat','work');service.inbox.registerConversation('other','other');};create();
 t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-service-input-'));rmSync(root,{recursive:true,force:true});});
 return {root,models,faux,policy,mainOptions,options,get service(){return service;},get auth(){return auth;},
  upload:(id,text,chat='chat')=>service.uploadFile(chat,id,{name:id+'.md',dataBase64:Buffer.from(text).toString('base64')}),
  submit:(key,message,files,revision)=>service.submit('chat',key,'work',message,revision,files.map(selection)),
  async reopen(){await service.close();create();}};
}
test('search opens an authentic dormant Main with inputFiles without inference or enqueueing',async t=>{
 const f=fixture(t);f.faux.setResponses([finish('Answer-only-search-needle')]);
 const item=await f.service.submit('chat','search-one','work','An unrelated question');await f.service.waitForIdle();
 const calls=f.faux.state.callCount,auth=f.auth;await f.reopen();
 const page=await f.service.searchConversations('Answer-only-search-needle');assert.equal(page.items[0].match.requestId,item.id);
 assert.equal((await f.service.conversationInput('chat',item.id)).outcome.message,'Answer-only-search-needle');
 assert.equal(f.faux.state.callCount,calls);assert.equal(f.auth,auth);assert.equal(f.service.inbox.list('work',500).length,1);
});

test('service factory installs the actual provider; draft bytes stay private, accepted bytes reach Main, retry and restart send nothing',async t=>{
 const f=fixture(t),text='\uFEFFsource value 42\r\n',file=await f.upload('one',text);await f.upload('draft','PRIVATE UNSENT DRAFT');
 assert.equal(f.auth,0);assert.equal(f.faux.state.callCount,0);const contexts=[];
 f.faux.setResponses([c=>{contexts.push(JSON.stringify(c));return tool('input_read',{datasetId:file.blob.datasetId,sourceId:file.blob.sourceId});},
  c=>{contexts.push(JSON.stringify(c));const result=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
   assert.equal(result.text,text);assert.equal(result.hash,file.sha256);return fauxAssistantMessage('Read current value 42.');}]);
 const accepted=await f.submit('one','Read the attached source.',[file],1);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(accepted.id).state,'answered');assert.doesNotMatch(contexts.join('\n'),/PRIVATE UNSENT DRAFT/);
 const before=(await f.service.status('work')).main.calls,events=f.service.inbox.events('chat').length,calls=f.auth;
 await assert.rejects(f.submit('one','Read the attached source.',[]),/inbox-request-conflict/);
 await f.reopen();const replay=await f.submit('one','Read the attached source.',[file],1);await f.service.waitForIdle();
 assert.equal(replay.id,accepted.id);assert.equal(replay.state,'answered');assert.equal(f.auth,calls);
 assert.equal(f.service.inbox.events('chat').length,events);assert.deepEqual((await f.service.status('work')).main.calls,before);
 const store=new InputFileStore({directory:f.root,workId:'work',inbox:f.service.inbox,policy:f.policy});store.base.withdraw(file.blob.datasetId,'file','test source withdrawal');
 assert.equal((await f.submit('one','Read the attached source.',[file],1)).state,'blocked');assert.equal(f.auth,calls);
});
test('a factory that ignores opt-in is rejected before any upload, message admission, or model call',async t=>{
 const f=fixture(t,{ignore:true});await assert.rejects(f.upload('one','source'),/input-file-main-provider-mismatch/);
 assert.deepEqual(f.service.inbox.listFileDrafts('chat'),[]);assert.deepEqual(f.service.inbox.list('work'),[]);assert.equal(f.auth,0);
});
test('disabled intake and foreign uploads never become a plain text request',async t=>{
 const disabled=fixture(t,{enabled:false});await assert.rejects(disabled.upload('one','source'),/input-files-not-enabled/);
 await assert.rejects(disabled.service.submit('chat','one','work','read',1,[{uploadId:'fake',sha256:'a'.repeat(64)}]),/input-files-not-enabled/);
 assert.equal(disabled.auth,0);const f=fixture(t),foreign=await f.upload('other','private other','other');
 await assert.rejects(f.submit('one','read',[foreign]),/file-draft-not-found/);assert.equal(f.auth,0);assert.equal(f.service.inbox.list('work').length,0);
});
test('queued immutable upload version survives same-name upload, pause and service restart without execution',async t=>{
 const f=fixture(t),first=await f.upload('version1','old bytes');await f.service.stopWork('work');
 const queued=await f.submit('one','Read original selected version.',[first]);
 await f.service.uploadFile('chat','version2',{name:first.name,dataBase64:Buffer.from('new bytes').toString('base64')});
 await f.reopen();f.service.wake();await f.service.waitForIdle();assert.equal(f.auth,0);assert.equal(f.service.inbox.get(queued.id).state,'queued');
 assert.equal((await f.service.status('work')).paused,true);assert.equal(f.service.inbox.get(queued.id).attachmentManifest.items[0].sha256,first.sha256);
 f.faux.setResponses([tool('input_read',{datasetId:first.blob.datasetId,sourceId:'file'}),c=>{const result=JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);assert.equal(result.text,'old bytes');return finish('Read original bytes.');}]);
 f.service.resumeWork('work');await f.service.waitForIdle();assert.equal(f.service.inbox.get(queued.id).state,'answered');assert.equal(f.auth,2);
});
test('interrupted inbox settlement recovers only an actual completed file phase, without resending',async t=>{
 const f=fixture(t),file=await f.upload('one','source');await f.service.stopWork('work');
 const item=await f.submit('one','Read source.',[file]);await f.service.close();
 const {ServiceInbox}=await import('../src/runtime/main/service-inbox.ts'),inbox=new ServiceInbox(f.options.inboxFile);inbox.pauseWork('work',false);
 const claim=inbox.claimNext('prior'),store=new InputFileStore({directory:f.root,workId:'work',inbox,policy:f.policy});
 f.faux.setResponses([finish('Actual completed phase.')]);const main=await openMain({...f.mainOptions,inputFiles:store.forMain()});
 main.prepareInput(item.id,1,item.message);await main.run(item.id,item.message);await main.close();const calls=f.auth;
 await f.reopen();assert.deepEqual((await f.service.recover()).needsInspection,[item.id]);inbox.executorStopped('prior');
 assert.deepEqual((await f.service.recover()).recovered,[item.id]);assert.equal(f.auth,calls);assert.equal(f.service.inbox.get(item.id).state,'answered');
 inbox.settle(claim,{state:'answered',message:'Actual completed phase.'});inbox.close();
});
test('standard service host factory passes private intake to a real Main without custom openWork',async t=>{
 const f=fixture(t);await f.service.close();const options={...f.mainOptions,directory:join(f.root,'standard')};
 const host={options,inputFileIntake:{directory:options.directory,policy:f.policy},projects:[],resolveProject:()=>({...options})};
 const {service,conversationId}=await openServiceHost('unused',undefined,{loader:async()=>host});
 try{const file=await service.uploadFile(conversationId,'standard',{name:'standard.md',dataBase64:Buffer.from('standard source').toString('base64')});
  f.faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),finish('Standard host used the file.')]);
  const item=await service.submit(conversationId,'standard','work','Read standard source.',undefined,[selection(file)]);await service.waitForIdle();
  assert.equal(service.inbox.get(item.id).state,'answered');assert.equal(f.faux.state.callCount,2);
 }finally{await service.close();}
});
