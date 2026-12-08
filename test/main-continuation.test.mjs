import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {runCheck} from '../src/runtime/artifacts/verification-process.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=message=>fauxAssistantMessage(message);
const last=c=>JSON.parse(c.messages.findLast(message=>message.role==='toolResult').content.find(block=>block.type==='text').text);
const remember={id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Reply language',statement:'Use French',conditions:'General replies',topics:['language'],origin:'user-statement',evidence:'current-request',quote:'Please use French',reason:'Explicit user request'};
const forget=call('retract_memory',{id:'language',expectedVersion:1,quote:'Forget my language preference',reason:'User withdrawal'});
const request='Forget my language preference. Then list the retained requirements.';
async function setup(t,responses=[forget,finish('Keep all work local.')],extra={}){
 const root=mkdtempSync(join(tmpdir(),'mira-continuation-')),file=join(root,'inbox.sqlite');
 const faux=fauxProvider({api:'continuation-test',tokensPerSecond:Infinity});faux.setResponses([call('remember',remember),finish('Recorded.'),...responses]);
 const models=createModels();models.setProvider(faux.provider);
 const config={directory:join(root,'main'),workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
   memory:{file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private']},
   grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:20},...extra};
 const options={inboxFile:file,openWork:()=>openMain(config)};let service=new MainService(options);
 t.after(async()=>{await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-continuation-'));rmSync(root,{recursive:true,force:true});});
 await service.submit('chat','seed','work','Please use French.\nKeep all work local.');await service.waitForIdle();
 return {root,file,config,options,faux,get service(){return service;},async reopen(){await service.close();service=new MainService(options);}};
}

test('stopping during authorization after a memory withdrawal prevents dispatch and does not resume after reopen',{timeout:10000},async t=>{
 let calls=0,entered;const ready=new Promise(resolve=>{entered=resolve;});
 const f=await setup(t,[forget,finish('Keep all work local.')],{authorize:async signal=>{
   if(++calls===4){entered();await new Promise((resolve,reject)=>{if(signal.aborted)reject(Error('aborted'));else signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});});}
   return {apiKey:'test'};
 }});
 const item=await f.service.submit('chat','stop','work',request,1);await ready;await f.service.stopWork('work');
 assert.equal(f.service.inbox.get(item.id).state,'blocked');assert.equal(f.faux.state.callCount,3);
 assert.equal((await f.service.status('work')).main.calls.at(-1).state,'not-started');
 await f.reopen();f.service.resumeWork('work');await f.service.waitForIdle();assert.equal(f.faux.state.callCount,3);
});

test('after a memory withdrawal, text outside the current user input cannot become a new user memory source',async t=>{
 const f=await setup(t,[forget,call('remember',{...remember,id:'fabricated',quote:'Host continuation',statement:'Fabricated user policy'}),c=>{
   assert.match(JSON.stringify(c.messages.at(-1)),/memory-quote-not-in-current-user-input/);return finish('No fabricated preference.');
 }]);
 const item=await f.service.submit('chat','source','work',request,1);await f.service.waitForIdle();
 assert.equal(f.service.inbox.get(item.id).state,'answered');const main=await openMain(f.config);
 try{assert.deepEqual(main.memoryExport().records.map(item=>item.current.id),['language']);}finally{await main.close();}
});

test('a memory withdrawal after a written file keeps it without repeating its write or check',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-continuation-project-'));let checks=0;
 writeFileSync(join(root,'answer.mjs'),'export const answer=0;');
 writeFileSync(join(root,'check.mjs'),'import assert from "node:assert/strict";import {answer} from "./answer.mjs";assert.equal(answer,42);');
 t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-continuation-project-'));rmSync(root,{recursive:true,force:true});});
 const f=await setup(t,[call('read_files',{paths:['answer.mjs']}),()=>call('write_files',{files:[{path:'answer.mjs',content:'export const answer=42;'}]}),
   ()=>forget,()=>fauxAssistantMessage('Verified change retained.')],{workspace:{root,files:['answer.mjs','check.mjs'],writablePaths:['answer.mjs'],execution:'trusted-local',
     checks:[{id:'test',description:'Answer equals 42',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]},
     checkRunner:async(...args)=>{checks++;return runCheck(...args);}});
 const text='Fix answer to 42. Forget my language preference. Deliver the checked artifact.';
 const item=await f.service.submit('chat','artifact','work',text,1);await f.service.waitForIdle();
 const result=f.service.inbox.get(item.id);assert.equal(result.state,'answered');assert.equal(result.outcome.message,'Verified change retained.');
 assert.equal(checks,1);assert.equal(readFileSync(join(root,'answer.mjs'),'utf8'),'export const answer=42;');
 const calls=f.faux.state.callCount;await f.reopen();await f.service.submit('chat','artifact','work',text,1);await f.service.waitForIdle();
 assert.equal(checks,1);assert.equal(f.faux.state.callCount,calls);
});
