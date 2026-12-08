// Native image event qualification: no raw page payloads in Main-visible diagnostics.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChildAgentSession} from '../src/runtime/delegation/child-agent-session.ts';
const image={type:'image',mimeType:'image/png',data:Buffer.from('private-image-payload-for-echo-test').toString('base64')};
for(const kind of ['fragmented-user-event','full-history-event','malformed-image-event','oversized-idle-line'])test(kind+' omits image bytes from persisted worker result',async t=>{
 const stateDir=mkdtempSync(join(tmpdir(),'mira-pdf-echo-'));t.after(()=>rmSync(stateDir,{recursive:true,force:true}));
 const events=[],faults=[];let spawned;
 const spawnChild=()=>{
  const child=new EventEmitter();spawned=child;child.stdout=new PassThrough();child.stderr=new PassThrough();child.pid=4242;child.exitCode=null;
  const emit=value=>child.stdout.write(JSON.stringify(value)+'\n');
  child.stdin=new Writable({write(chunk,_encoding,done){for(const raw of String(chunk).trim().split('\n')){
   const input=JSON.parse(raw);
   if(input.type==='set_auto_retry')emit({id:input.id,type:'response',success:true});
   if(input.type!=='prompt')continue;
   emit({id:input.id,type:'response',success:true});
   if(kind==='malformed-image-event'){child.stdout.write('{"type":"image","data":"'+image.data+'\n');continue;}
   if(kind==='fragmented-user-event'){
    const raw=JSON.stringify({type:'message_start',message:{role:'user',content:[image]}})+'\n';
    for(let i=0;i<raw.length;i+=7)child.stdout.write(raw.slice(i,i+7));
   }
   emit({type:'message_end',message:{role:'assistant',provider:'openai-codex',model:'gpt-6-luna',stopReason:'stop',
    usage:{input:2,output:1,cacheRead:0,cacheWrite:0,totalTokens:3,cost:{total:0}},content:[{type:'text',text:'Observed chart summary'}]}});
   emit({type:'agent_end',messages:kind==='full-history-event'?[{role:'user',content:[image,{type:'image',source:{type:'base64',data:image.data}}]}]:[]});
  }done();}});return child;
 };
 const session=new ChildAgentSession({kind:'pi',executable:process.execPath,cwd:stateDir,stateDir,model:'openai-codex/gpt-6-luna',
  maximumTimeoutMs:5000,stallWindowMs:1000,onEvent:event=>events.push(event),onFault:reason=>faults.push(reason)},spawnChild,
  {terminate:(child,done)=>{child.exitCode=0;child.emit('close',0,null);done(null);},waitMs:50});
 try{
  const result=await session.turn({prompt:'Summarize admitted page',timeoutMs:3000});
  if(kind==='malformed-image-event'){assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'invalid-ndjson');}
  else{assert.equal(result.state,'completed');assert.equal(result.response,'Observed chart summary');assert.equal(result.usage.total_tokens,3);
   assert.match(result.stdout,/Observed chart summary/,'ordinary protocol diagnostics remain useful');}
  assert.ok(!JSON.stringify({result,events}).includes(image.data),'raw image base64 leaked through result or events');
  if(['fragmented-user-event','full-history-event'].includes(kind))assert.match(result.stdout,/payloadOmitted/);
  if(kind==='oversized-idle-line'){
   spawned.stdout.write('x'.repeat(32*1024*1024+1));await new Promise(setImmediate);
   assert.equal(session.available,false);assert.deepEqual(faults,['output-limit']);assert.equal(session.localExecution().state,'stopped');
  }
 }finally{await session.close();}
});
