import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {MainContinuations} from '../src/runtime/main/main-continuation.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='Done')=>fauxAssistantMessage(message);
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
async function setup(t,responses=[]){
 const root=mkdtempSync(join(tmpdir(),'mira-history-refresh-')),file=join(root,'inbox.sqlite'),handles=[];
 const faux=fauxProvider({api:'history-refresh',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 faux.setResponses([finish(),call('find_conversation_history',{query:'old-source'}),finish('old-dependent-answer'),finish(),...responses]);
 const options={directory:root,models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,
   historyCatalog:()=>['source','reader'],grant:{id:'shared',provider:'faux',model:'faux-1',maxCalls:30,expiresAt:Date.now()+120000}};
 const open=async id=>{const main=await openMain({...options,workId:id});handles.push(main);return main;};
 let main=await open('source');await main.run('original','old-source');await main.close();
 main=await open('reader');await main.run('lookup','Keep files local. Find my earlier requirements.');await main.close();
 main=await open('source');await main.run('correction','Use new-source instead');await main.close();
 const serviceOptions={inboxFile:file,openWork:open};let service=new MainService(serviceOptions);
 t.after(async()=>{await service.close();for(const main of handles)await main.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-history-refresh-'));rmSync(root,{recursive:true,force:true});});
 return {root,file,options,faux,open,serviceOptions,get service(){return service;},async reopen(){await service.close();service=new MainService(serviceOptions);}};
}
const refreshed=c=>{
 const text=JSON.stringify(c);assert.match(text,/Keep files local/);assert.match(text,/conversation-history-changed/);
 assert.ok(!text.includes('old-source'));assert.ok(!text.includes('old-dependent-answer'));
 return call('find_conversation_history',{query:'new-source'});
};

test('unstarted input can follow successive automatic rotations but cannot move once admitted',async t=>{
 const f=await setup(t);await f.service.close();let main=await f.open('reader');
 await main.amend('first-context-refresh');await main.close();main=await f.open('reader');
 assert.equal(main.prepareInput('queued',1,'Keep my request').revision,2);
 await main.amend('second-context-refresh');await main.close();main=await f.open('reader');
 assert.equal(main.prepareInput('queued',1,'Keep my request').revision,3);
 assert.throws(()=>main.prepareInput('queued',1,'Different request'),/continuation-input-conflict/);
 main.journal.beginInput('conversation:reader:3','queued','Keep my request');
 await main.amend('third-context-refresh');await main.close();main=await f.open('reader');
 assert.equal(main.prepareInput('queued',1,'Keep my request').revision,3);
 const planner=new MainContinuations(main.journal,main.authority,main.binding);
 assert.throws(()=>planner.refresh(planner.phase('queued',1,'Keep my request')),/requires-unstarted-input/);
});
