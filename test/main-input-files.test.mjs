import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {openMain} from '../src/runtime/main/main.ts';
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
function freshReplay(root,grant,item){
 const code=`import {createModels,fauxProvider} from '@earendil-works/pi-ai';
 import {openMain} from ${JSON.stringify(new URL('../src/runtime/main/main.ts',import.meta.url).href)};
 import {InputFileStore} from ${JSON.stringify(new URL('../src/runtime/knowledge/input-file-store.ts',import.meta.url).href)};
 import {ServiceInbox} from ${JSON.stringify(new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href)};
 import {join} from 'node:path';import assert from 'node:assert/strict';
 const [directory,grantJson,itemJson]=process.argv.slice(1),grant=JSON.parse(grantJson),item=JSON.parse(itemJson);
 const inbox=new ServiceInbox(join(directory,'service.sqlite')),store=new InputFileStore({directory,workId:'work',inbox,policy:{maxBytes:65536,allowedExtensions:['.md','.txt']}});
 const models=createModels(),faux=fauxProvider({api:'main-input-test',tokensPerSecond:Infinity});models.setProvider(faux.provider);let auth=0;
 const main=await openMain({directory,workId:'work',sources:[],models,grant,inputFiles:store.forMain(),authorize:async()=>{auth++;throw Error('replay-must-not-send');}});
 try{const before=main.status().calls,outcome=await main.run(item.id,item.message);assert.deepEqual(main.status().calls,before);assert.equal(auth,0);assert.equal(faux.state.callCount,0);
 console.log(JSON.stringify({state:outcome.state,auth,newModelCalls:faux.state.callCount,ledgerUnchanged:true}));}finally{await main.close();inbox.close();}`;
 return new Promise((resolveResult,reject)=>{const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,root,JSON.stringify(grant),JSON.stringify({id:item.id,message:item.message})],{windowsHide:true});
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);child.on('error',reject);child.on('close',code=>{try{if(code!==0)throw Error(stderr);resolveResult(JSON.parse(stdout));}catch(error){reject(error);}});});
}
// A scripted provider checks actual Main/provider/journal behavior, not model quality or autonomous acceptance.
async function fixture(t,{workspace=false,inputProject,mainProject}={}){
 const root=mkdtempSync(join(tmpdir(),'mira-main-input-')),inbox=new ServiceInbox(join(root,'service.sqlite'));inbox.registerConversation('chat','work',inputProject);
 const store=new InputFileStore({directory:root,workId:'work',inbox,policy:{maxBytes:65536,allowedExtensions:['.md','.txt']}});
 const upload=(id,text)=>store.upload('chat',id,{name:id+'.md',dataBase64:Buffer.from(text).toString('base64')});
 const models=createModels(),faux=fauxProvider({api:'main-input-test',tokensPerSecond:Infinity});models.setProvider(faux.provider);let main,authCalls=0;
 const options={directory:root,workId:'work',sources:[],models,inputFiles:store.forMain(),authorize:async()=>{authCalls++;return {apiKey:'fixture'};},grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+120000}};
 if(mainProject)options.project=mainProject;
 if(workspace){const project=join(root,'project');mkdirSync(project);writeFileSync(join(project,'answer.md'),'original');
  writeFileSync(join(project,'check.mjs'),'import {readFileSync} from "node:fs";import assert from "node:assert/strict";assert.equal(readFileSync("answer.md","utf8"),"value 42");console.log("value 42");');
  options.workspace={root:project,files:['answer.md','check.mjs'],writablePaths:['answer.md'],execution:'trusted-local',checks:[{id:'format',description:'Fixture source-dependent value',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]};}
 main=await openMain(options);t.after(async()=>{await main.close();inbox.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-input-'));rmSync(root,{recursive:true,force:true});});
 return {root,inbox,store,models,faux,options,upload,get main(){return main;},get authCalls(){return authCalls;},
  async reopen(overrides={}){await main.close();main=await openMain({...options,...overrides});return main;},
  accept(file,client='one'){const item=inbox.submit({conversationId:'chat',clientRequestId:client,binding:main.binding,message:'Read the attached file and cite its exact current source.',attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});
   const claim=inbox.claimNext('executor');assert.equal(claim.request.id,item.id);main.prepareInput(item.id,item.binding.revision,item.message);return {item,claim};}};
}
test('Main reads the accepted immutable file with a scoped receipt, excludes a draft, and reopens without inference',async t=>{
 const f=await fixture(t),source='\uFEFF原始來源\r\nvalue 42\r\n',file=f.upload('one',source);f.upload('draft','PRIVATE DRAFT MUST NOT LOAD');
 const {item,claim}=f.accept(file);let receipt;const contexts=[];
 f.faux.setResponses([c=>{contexts.push(JSON.stringify(c));return tool('input_read',{datasetId:file.blob.datasetId,sourceId:file.blob.sourceId});},
  c=>{contexts.push(JSON.stringify(c));const result=last(c);assert.equal(result.text,source);assert.equal(result.hash,file.sha256);receipt=result.receiptId;
   return fauxAssistantMessage('Current attached source says value 42.');}]);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'answered');assert.equal(f.faux.state.callCount,2);f.inbox.settle(claim,result);
 assert.match(contexts[0],/Accepted source DATA|inputFiles/);assert.doesNotMatch(contexts.join('\n'),/PRIVATE DRAFT MUST NOT LOAD/);
 assert.equal(f.main.receipt(item.id).input.message,item.message);const before=f.main.status().calls,auth=f.authCalls;
 await f.reopen();assert.deepEqual(await f.main.run(item.id,item.message),result);assert.equal(f.authCalls,auth);assert.deepEqual(f.main.status().calls,before);
 await f.main.close();assert.deepEqual(await freshReplay(f.root,f.options.grant,item),{state:'answered',auth:0,newModelCalls:0,ledgerUnchanged:true});await f.reopen();
 
 
 assert.equal(f.inbox.get(item.id).message,item.message);assert.equal(f.inbox.get(item.id).attachmentManifest.hash,item.attachmentManifest.hash);
});

test('after a source is withdrawn and the work amended, Main keeps the accepted user message but not the withdrawn content',async t=>{
 const f=await fixture(t),file=f.upload('retired-source','PRIVATE SOURCE: option cobalt has the highest score.'),{item,claim}=f.accept(file);
 f.faux.setResponses([()=>tool('input_read',{datasetId:file.blob.datasetId,sourceId:file.blob.sourceId}),
  c=>{assert.match(last(c).text,/PRIVATE SOURCE/);return fauxAssistantMessage('Cobalt scores highest in the attached source.');}]);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'answered');f.inbox.settle(claim,result);
 f.store.base.withdraw(file.blob.datasetId,file.blob.sourceId,'Retire the admitted private comparison');await f.main.amend();await f.reopen();
 const callsBefore=f.main.status().calls,authBefore=f.authCalls;
 // The accepted original user message remains available independently of the retired attachment.
 assert.equal(f.main.receipt(item.id,item.binding.revision).input.message,item.message);assert.equal(f.inbox.get(item.id).message,item.message);
 assert.deepEqual(f.main.status().calls,callsBefore);assert.equal(f.authCalls,authBefore);
 const next=f.inbox.submit({conversationId:'chat',clientRequestId:'fresh-choice',binding:f.main.binding,message:'Consider a fresh choice without any attached file.'});
 const nextClaim=f.inbox.claimNext('executor');assert.equal(nextClaim.request.id,next.id);f.main.prepareInput(next.id,next.binding.revision,next.message);
 f.faux.setResponses([c=>{const context=JSON.stringify(c);assert.ok(context.includes(item.message),'original accepted user quote remains in continuity');
   assert.ok(!context.includes('PRIVATE SOURCE'));return fauxAssistantMessage('Fresh choice answered.');}]);
 const fresh=await f.main.run(next.id,next.message);assert.equal(fresh.state,'answered');f.inbox.settle(nextClaim,fresh);
});
test('Main catches admission withdrawal before the next request and retains known first-call accounting',async t=>{
 const f=await fixture(t),file=f.upload('one','admitted source'),{item}=f.accept(file);
 f.faux.setResponses([()=>{f.store.base.withdraw(file.blob.datasetId,'file','revoked while request was executing');return fauxAssistantMessage('Must not become delivered.');}]);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'blocked');assert.equal(f.faux.state.callCount,1);assert.equal(f.authCalls,1);
 assert.equal(f.main.receipt(item.id).outcome,undefined);assert.equal(f.main.status().calls.filter(call=>call.state==='completed').length,1);
});

test('a withdrawal after a completed input read cannot be bypassed or revived on fresh-process reopen',async t=>{
 const f=await fixture(t),file=f.upload('lazy-source','PRIVATE WITHDRAWABLE CONTENT'),{item}=f.accept(file);
 f.faux.setResponses([tool('read_resources',{}),tool('input_read',{datasetId:file.blob.datasetId,sourceId:file.blob.sourceId}),c=>{
  assert.match(last(c).text,/PRIVATE WITHDRAWABLE CONTENT/);
  f.store.base.withdraw(file.blob.datasetId,file.blob.sourceId,'Withdraw after the selected tool read');
  return fauxAssistantMessage('Must not deliver withdrawn contents.');
 }]);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'blocked');
 assert.equal(f.faux.state.callCount,3);assert.equal(f.authCalls,3);assert.equal(f.main.receipt(item.id).outcome,undefined);
 const before=f.main.status().calls;await f.reopen();assert.equal((await f.main.run(item.id,item.message)).state,'blocked');
 assert.deepEqual(f.main.status().calls,before);assert.equal(f.authCalls,3);
 assert.equal((await freshReplay(f.root,f.options.grant,item)).newModelCalls,0);
});
test('first admission cannot attach one project file to a differently configured Main',async t=>{
 const f=await fixture(t,{inputProject:{id:'project-a',profileHash:'a'.repeat(64)},mainProject:{id:'project-b',profileHash:'b'.repeat(64)}}),file=f.upload('one','project-a private source');
 assert.throws(()=>f.accept(file),/input-file-project-mismatch/);assert.equal(f.authCalls,0);assert.equal(f.faux.state.callCount,0);
});
test('a forged provider withdrawal receipt cannot bypass the actual authority fence or create an omitted input phase',async t=>{
 const f=await fixture(t),file=f.upload('one','private source');const {item}=f.accept(file);
 await f.reopen({inputFiles:{...f.options.inputFiles,available:()=>false,withdrawal:()=>({operationId:'fake',workId:'work',uploadId:file.uploadId,sha256:file.sha256,transitionId:'fake-transition',fromRevision:1,toRevision:2})}});
 assert.throws(()=>f.main.prepareInput(item.id,1,item.message),/input-file-unavailable/);assert.equal(f.authCalls,0);assert.equal(f.faux.state.callCount,0);
});
test('source withdrawal before a write prevents the write through actual Main tool execution',async t=>{
 const f=await fixture(t,{workspace:true}),file=f.upload('one','value 42'),{item,claim}=f.accept(file);
 f.faux.setResponses([()=>tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),
  ()=>tool('read_files',{paths:['answer.md']}),c=>{assert.equal(last(c).files[0].text,'original');
   f.store.base.withdraw(file.blob.datasetId,'file','withdraw before write');return tool('write_files',{files:[{path:'answer.md',content:'value 42'}]});}]);
 const outcome=await f.main.run(item.id,item.message);assert.equal(outcome.state,'blocked');assert.equal(f.faux.state.callCount,3);
 assert.equal(readFileSync(join(f.options.workspace.root,'answer.md'),'utf8'),'original');assert.equal(f.main.journal.entries('workspace-write:work:').length,0);
 f.inbox.settle(claim,outcome);await f.main.amend();await f.reopen();
 const next=f.inbox.submit({conversationId:'chat',clientRequestId:'inspect',binding:f.main.binding,message:'Inspect the workspace without using withdrawn source data.'});
 const nextClaim=f.inbox.claimNext('executor');f.main.prepareInput(next.id,next.binding.revision,next.message);
 f.faux.setResponses([()=>tool('read_files',{paths:['answer.md']}),c=>{
  assert.equal(last(c).files[0].text,'original');assert.doesNotMatch(JSON.stringify(c),/value 42/);
  return fauxAssistantMessage('The file was not changed.');}]);
 const inspected=await f.main.run(next.id,next.message);assert.equal(inspected.state,'answered');f.inbox.settle(nextClaim,inspected);
});
