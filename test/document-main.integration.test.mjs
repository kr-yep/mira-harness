import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {DocumentTools} from '../src/runtime/documents/document-tools.ts';
import {documentFixture,png,project} from './document-tools.test.mjs';

const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
// The faux provider asserts real SDK outgoing contexts and durable Main behavior.
// It provides no evidence of autonomous model understanding or real Docling runs.
// Faux-only grants must not expire because other test files saturate this machine.
// Expiry behavior is exercised below with a controlled clock and an explicit finite grant.
async function fixture(t,{imageCapable=true,workspace=false,expiresAt=Number.MAX_SAFE_INTEGER}={}){
 const f=documentFixture(t),models=createModels(),faux=fauxProvider({api:'main-document-test',tokensPerSecond:Infinity,
  models:[{id:'faux-1',input:imageCapable?['text','image']:['text']}]});models.setProvider(faux.provider);
 let main,auth=0;const contexts=[];
 const options={directory:f.root,workId:'work',sources:[],models,project,inputFiles:f.provider,documents:f.factory,
  authorize:async()=>{auth++;return {apiKey:'fixture'};},grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:30,expiresAt}};
 if(workspace){const root=path.join(f.root,'workspace');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'answer.md'),'original');
  options.workspace={root,files:['answer.md'],writablePaths:['answer.md'],execution:'trusted-local',checks:[{id:'fixture',description:'Engineering content check',
   executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]};}
 main=await openMain(options);f.closeHooks.push(()=>main.close());
 return {...f,options,faux,contexts,get main(){return main;},get auth(){return auth;},
  responses(steps){faux.setResponses(steps.map(step=>c=>{contexts.push(structuredClone(c));try{return step(c);}catch(error){console.error(error.stack);throw error;}}));},
  accept(file,client='one'){const item=f.submit(file,main.binding,client),claim=f.inbox.claimNext('fixture');assert.equal(claim.request.id,item.id);
   main.prepareInput(item.id,item.binding.revision,item.message);return {item,claim};},
  async reopen(){await main.close();main=await openMain(options);return main;}};
}
function extraction(f,item,file,{view=true,afterView,finish=true}={}){
 let id,receipt;const steps=[()=>tool('list_documents',{}),
  c=>{const source=last(c).sources[0];assert.equal(source.rootRequestId,item.id);assert.equal(source.uploadId,file.uploadId);
   return tool('start_document',{rootRequestId:source.rootRequestId,uploadId:source.uploadId,pages:[1]});},
  c=>{id=last(c).documentId;return tool('collect_document',{documentId:id});},
  c=>{return tool('read_document_page',{documentId:id,pageNo:1,limit:1});},
  c=>{assert.equal(last(c).items[0].text,'PRIVATE ORIGINAL 0');
   return view?tool('view_document_page',{documentId:id,pageNo:1}):fauxAssistantMessage('Extraction remains unverified.');}];
 if(view)steps.push(c=>{const m=c.messages.findLast(m=>m.role==='toolResult');assert.equal(m.toolName,'view_document_page');
  assert.equal(m.content[1].mimeType,'image/png');assert.deepEqual(Buffer.from(m.content[1].data,'base64'),png);
  return afterView?afterView(c,{id,receipt}):fauxAssistantMessage('Original page reviewed in engineering fixture; extraction remains unverified.');});
 if(!finish)steps.pop();return {steps,get id(){return id;},get receipt(){return receipt;}};
}

test('registered Main discovers, collects, reads and sends actual PNG; receipt delivery and reopen reuse zero calls',async t=>{
 const f=await fixture(t),file=f.upload(),{item,claim}=f.accept(file),flow=extraction(f,item,file);f.responses(flow.steps);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'answered',JSON.stringify(result));assert.equal(f.faux.state.callCount,6);
 f.inbox.settle(claim,result);
 const before=f.main.status().calls,auth=f.auth;assert.deepEqual(await f.main.run(item.id,item.message),result);
 await f.reopen();assert.deepEqual(await f.main.run(item.id,item.message),result);assert.equal(f.auth,auth);assert.deepEqual(f.main.status().calls,before);assert.equal(f.faux.state.callCount,6);
 const sent=JSON.stringify(f.contexts);for(const secret of [f.root,'file:', 'PRIVATE EXECUTION LOG','assets/'])assert.ok(!sent.includes(secret),secret);
});

for(const expired of [false,true])test(`document delivery after 147 seconds: ${expired?'finite grant still blocks':'faux fixture is independent of suite load'}`,async t=>{
 const start=Date.now();t.mock.timers.enable({apis:['Date'],now:start});
 const f=await fixture(t,expired?{expiresAt:start+120000}:{}),file=f.upload(),{item}=f.accept(file),flow=extraction(f,item,file);
 // Move the admission clock across the old fixture deadline just before the last request.
 const read=flow.steps[4];flow.steps[4]=c=>{const response=read(c);t.mock.timers.setTime(start+147000);return response;};
 f.responses(flow.steps);const result=await f.main.run(item.id,item.message);
 t.diagnostic(JSON.stringify({expired,result,calls:f.faux.state.callCount}));
 assert.equal(result.state,expired?'blocked':'answered',JSON.stringify(result));
 assert.equal(f.faux.state.callCount,expired?5:6);assert.equal(f.auth,expired?5:6);
 if(expired)assert.equal(result.recovery.reason,'not-delivered');
});

test('text-only Main reads document metadata without image blocks; image requests report capability refusal',async t=>{
 const f=await fixture(t,{imageCapable:false}),file=f.upload(),{item}=f.accept(file);const flow=extraction(f,item,file,{view:false});
 const steps=flow.steps;steps[4]=c=>tool('view_document_page',{documentId:last(c).documentId,pageNo:1});steps.push(c=>{
  const m=c.messages.findLast(m=>m.role==='toolResult');assert.equal(m.isError,true);assert.match(JSON.stringify(m.content),/image-input-unavailable/);
  return fauxAssistantMessage('Image input is unavailable; no visual verification claimed.');});f.responses(steps);
 const outcome=await f.main.run(item.id,item.message);assert.equal(outcome.state,'answered');assert.equal(f.faux.state.callCount,6);
 assert.ok(f.contexts.every(c=>!c.messages.some(m=>m.role==='toolResult'&&m.content.some(x=>x.type==='image'))));
});

