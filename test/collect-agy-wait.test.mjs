import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage,fauxToolCall } from '@earendil-works/pi-ai';
import { collectAgyCompletion,agentTools } from '../src/runtime/delegation/agent-tools.ts';
import { AgyWorker } from '../src/runtime/delegation/agy-worker.ts';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { openFixture,context } from './fixtures/durable-runtime.mjs';

const binding={workId:'work',revision:1},model='gemini-3.8-flash-medium';
const result={state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',response:'candidate',numTurns:1,stdout:'',stderr:'',wallMs:1,exitCode:0};
function clockWorker(states=['running']){
 let elapsed=0;const waits=[],flushes=[];
 return {waits,flushes,now:()=>elapsed,queued:()=>undefined,
  async collect(id,_binding,wait){waits.push(wait);elapsed+=wait;return {requestId:id,state:states.shift()??'running',ownedHere:true};},
  flushMessages:id=>flushes.push(id)};
}
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'mira-collect-wait-')),authority=new WorkAuthority(join(dir,'work.sqlite'));
 authority.create('work');const pending=[];
 const worker=new AgyWorker(join(dir,'agy.sqlite'),authority,{id:'test',expiresAt:Date.now()+60000,maxCalls:3,
  executable:process.execPath,cwd:dir,models:{[model]:'gemini'},timeoutMs:3000},()=>true,input=>new Promise(resolve=>{
   const numTurns=pending.length+1;pending.push(()=>resolve({...result,numTurns}));input.signal.addEventListener('abort',()=>resolve({...result,state:'unconfirmed',reason:'aborted'}),{once:true});
  }));
 t.after(async()=>{await worker.shutdown();authority.close();rmSync(dir,{recursive:true,force:true});});
 return {worker,pending,attempt:id=>({id,binding,model,prompt:'bounded evidence'})};
}

test('one host call spans bounded chunks and stops on completion',async()=>{
 const worker=clockWorker(['running','running','completed']);
 assert.equal((await collectAgyCompletion(worker,'one',binding,undefined,undefined,{now:worker.now})).state,'completed');
 assert.deepEqual(worker.waits,[30000,30000,30000]);
});
test('default deadline, schema ceiling, zero and short explicit waits remain bounded',async()=>{
 const worker=clockWorker();await collectAgyCompletion(worker,'one',binding,undefined,undefined,{now:worker.now});
 assert.deepEqual(worker.waits,[30000,30000,30000,30000,30000,30000]);
 for(const duration of [0,7,300001]){
  const w=clockWorker();const call=collectAgyCompletion(w,'one',binding,duration,undefined,{now:w.now});
  if(duration>300000)await assert.rejects(call,/invalid-agy-wait/);else{await call;assert.deepEqual(w.waits,[duration]);}
 }
 const w=clockWorker();await collectAgyCompletion(w,'one',binding,65001,undefined,{now:w.now});
 assert.deepEqual(w.waits,[30000,30000,5001]);
});
test('terminal, unknown and foreign receipts return after one read without looping',async()=>{
 for(const receipt of [{state:'completed',ownedHere:true},{state:'unconfirmed',ownedHere:false},
  {state:'running',ownedHere:false,needsHostInspection:true}]){
  const w=clockWorker();w.collect=async()=>{w.waits.push(1);return receipt;};
  assert.equal(await collectAgyCompletion(w,'one',binding),receipt);assert.equal(w.waits.length,1);
 }
});
test('parent and queued followup share one deadline and flush at each boundary',async()=>{
 const w=clockWorker();let pending=true,elapsed=0;const calls=[];
 w.queued=()=>pending?{requestId:'child',parent:'parent',state:'queued'}:undefined;
 w.collect=async(id,_binding,wait)=>{calls.push([id,wait]);elapsed+=wait;
  return {requestId:id,state:id==='parent'?'completed':'running',ownedHere:true};};
 w.flushMessages=id=>{if(id==='parent')pending=false;};
 assert.equal((await collectAgyCompletion(w,'child',binding,45000,undefined,{now:()=>elapsed})).state,'running');
 assert.deepEqual(calls,[['parent',30000],['child',15000]]);
});
test('unknown or foreign parents retain queued receipts without retrying',async()=>{
 for(const receipt of [{state:'unconfirmed',ownedHere:false},{state:'running',ownedHere:false,needsHostInspection:true}]){
  const w=clockWorker(),queued={requestId:'child',parent:'parent',state:'queued',needsHostInspection:false};
  w.queued=()=>queued;w.collect=async()=>{w.waits.push(1);return receipt;};
  assert.equal(await collectAgyCompletion(w,'child',binding),queued);assert.equal(w.waits.length,1);
 }
});
test('real worker completes across short chunks without a second vendor call',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));let calls=0;
 const collect=f.worker.collect.bind(f.worker);f.worker.collect=(...args)=>{calls++;return collect(...args);};
 const timer=setTimeout(()=>f.pending[0](),35);t.after(()=>clearTimeout(timer));
 assert.equal((await collectAgyCompletion(f.worker,'one',binding,1000,undefined,{chunkMs:5})).state,'completed');
 assert.ok(calls>1);assert.equal(f.pending.length,1);
});
test('abort promptly releases the real wait and retains the running receipt',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('one'));const abort=new AbortController();
 const started=performance.now(),timer=setTimeout(()=>abort.abort(),15);t.after(()=>clearTimeout(timer));
 await assert.rejects(collectAgyCompletion(f.worker,'one',binding,180000,abort.signal),{name:'AbortError'});
 assert.ok(performance.now()-started<1000);assert.equal(f.worker.inspect('one').state,'running');assert.equal(f.pending.length,1);
});
test('real queued successor is collected in the same host call',async t=>{
 const f=fixture(t);f.worker.launch(f.attempt('parent'));
 f.worker.message({...f.attempt('child'),previousRequestId:'parent'});
 const timer=setInterval(()=>f.pending.forEach(done=>done()),15);t.after(()=>clearInterval(timer));
 const receipt=await collectAgyCompletion(f.worker,'child',binding,1000,undefined,{chunkMs:5});
 assert.equal(receipt.requestId,'child');assert.equal(receipt.state,'completed');assert.equal(f.pending.length,2);
});
test('registered extension applies the default wait and exposes the raised schema',async t=>{
 const collectDefinition=agentTools({runtimeId:'fixture',routes:[{agent:'gemini',idPrefix:'agy-'}]}).tools.find(tool=>tool.name==='collect_agent');
 assert.equal(collectDefinition.parameters.properties.waitMs.maximum,300000);
 const dir=mkdtempSync(join(tmpdir(),'mira-collect-extension-'));let worker,waits=[],resolveTurn;
 const toolCall=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
 const runtime=await openFixture(dir,{extensionsFactory:authority=>{
  worker=new AgyWorker(join(dir,'agy.sqlite'),authority,{id:'test',expiresAt:Date.now()+60000,maxCalls:1,
   executable:process.execPath,cwd:dir,models:{[model]:'gemini'},timeoutMs:3000},()=>true,()=>new Promise(resolve=>{resolveTurn=()=>resolve(result);}));
  const collect=worker.collect.bind(worker);worker.collect=(...args)=>{waits.push(args[2]);return collect(...args);};
  return [agentTools({runtimeId:'fixture',authority,routes:[{agent:'gemini',worker,idPrefix:'agy-'}]})];
 },responses:[toolCall('start_agent',{agent:'gemini',model,brief:'bounded evidence'}),ctx=>{
  const receipt=JSON.parse(ctx.messages.findLast(m=>m.role==='toolResult').content[0].text);
  setTimeout(()=>resolveTurn(),15);return toolCall('collect_agent',{requestId:receipt.requestId});
 },ctx=>{assert.equal(JSON.parse(ctx.messages.findLast(m=>m.role==='toolResult').content[0].text).state,'completed');
  return fauxAssistantMessage('candidate collected');}]});
 t.after(async()=>{await worker.shutdown();await runtime.close();rmSync(dir,{recursive:true,force:true});});
 const done=await(await runtime.root.submit({type:'input',content:'collect bounded work',requestId:'one'},context)).wait(context);
 assert.equal(done.status,'done');assert.ok(waits.length>=1);assert.ok(waits.every(wait=>wait<=30000));
});
