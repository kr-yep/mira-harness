import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ChildAgentSession} from '../src/runtime/delegation/child-agent-session.ts';
const image={type:'image',mimeType:'image/png',data:Buffer.from('original-page-fixture').toString('base64')};

function fixture(t,options={}){
 const root=mkdtempSync(join(tmpdir(),'mira-image-send-')),writes=[];let spawned=0;
 const spawnChild=()=>{spawned++;const child=new EventEmitter();child.pid=4242;child.exitCode=null;
  child.stdout=new PassThrough();child.stderr=new PassThrough();const emit=value=>child.stdout.write(JSON.stringify(value)+'\n');
  child.stdin=new Writable({write(chunk,_encoding,done){for(const line of String(chunk).trim().split('\n')){
   const input=JSON.parse(line);writes.push(input);emit({type:'response',id:input.id,success:!options.rejectPrompt||input.type!=='prompt'});
   if(input.type!=='prompt'||options.rejectPrompt)continue;
   emit({type:'message_start',message:{role:'user',content:[{type:'text',text:input.message},...(input.images??[])]}});
   emit({type:'message_end',message:{role:'assistant',provider:'openai-codex',model:'gpt-6-luna',stopReason:'stop',
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{total:0}},content:[{type:'text',text:'page read'}]}});
   emit({type:'agent_end',messages:[]});
  }done();}});return child;};
 const session=new ChildAgentSession({kind:'pi',executable:process.execPath,cwd:root,stateDir:root,
  model:'openai-codex/gpt-6-luna',maximumTimeoutMs:5000,stallWindowMs:1000,...options},spawnChild,
  {terminate:(child,done)=>{child.exitCode=0;child.emit('close',0,null);done(null);},waitMs:50});
 t.after(async()=>{await session.close();rmSync(root,{recursive:true,force:true});});
 return {session,writes,get spawned(){return spawned;},turn:()=>session.turn({prompt:'Read the admitted page',timeoutMs:3000})};
}

test('Pi sends images in native prompt field; every followup invokes current source guard',async t=>{
 let calls=0,revoked=false;
 const f=fixture(t,{imageInput:true,beforeTurn:()=>{calls++;if(revoked)throw Error('source-withdrawn');},nativePages:sent=>sent.has('page-1')?[]:[{id:'page-1',image}]});
 const first=await f.turn();assert.equal(first.state,'completed');assert.deepEqual(f.writes.find(x=>x.type==='prompt').images,[image]);
 assert.ok(!JSON.stringify(first).includes(image.data));
 const second=await f.turn();assert.equal(second.state,'completed');assert.equal(f.writes.filter(x=>x.type==='prompt')[1].images,undefined);
 revoked=true;const blocked=await f.turn();assert.equal(blocked.state,'not-started');assert.match(blocked.reason,/source-withdrawn/);
 assert.equal(calls,3);assert.equal(f.writes.filter(x=>x.type==='prompt').length,2,'withdrawal does not write another inference request');
});

for(const options of [{imageInput:false},{imageInput:false,kind:'claude',model:'claude-opus-5-5'}])test('unsupported native image route rejects before spawn '+JSON.stringify(options),async t=>{
 const f=fixture(t,{...options,nativePages:()=>[{id:'page-1',image}]});const result=await f.turn();
 assert.equal(result.state,'not-started');assert.match(result.reason,/image-input-unavailable/);assert.equal(f.spawned,0);
});

test('preflight source failure stays definitely unsent, provider prompt rejection remains unconfirmed',async t=>{
 const stopped=fixture(t,{imageInput:true,beforeTurn:()=>{throw Error('source-withdrawn');}});
 assert.equal((await stopped.turn()).state,'not-started');assert.equal(stopped.spawned,0);
 const rejected=fixture(t,{imageInput:true,nativePages:()=>[{id:'page-1',image}],rejectPrompt:true});
 const result=await rejected.turn();assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'prompt-rejected');
 assert.equal(rejected.writes.filter(x=>x.type==='prompt').length,1);
});

test('image payload budget refuses oversized attachment before native writes',async t=>{
 const f=fixture(t,{imageInput:true,nativePages:()=>[{id:'page-1',image:{...image,data:'A'.repeat(8*1024*1024+4)}}]});
 const result=await f.turn();assert.equal(result.state,'not-started');assert.match(result.reason,/image-byte-cap/);assert.equal(f.spawned,0);
});

test('native Claude child receives the admitted page as a base64 content block and never again',async t=>{
 const f=fixture(t,{kind:'claude',model:'claude-opus-5-5',imageInput:true,nativePages:sent=>sent.has('page-1')?[]:[{id:'page-1',image}]});
 const first=await f.session.turn({prompt:'Read the admitted page',timeoutMs:300});
 const user=f.writes.find(x=>x.type==='user');
 assert.deepEqual(user.message.content,[{type:'text',text:'Read the admitted page'},{type:'image',source:{type:'base64',media_type:'image/png',data:image.data}}]);
 assert.ok(!JSON.stringify(first).includes(image.data),'result never carries the page bytes');
 assert.ok(f.session.sentPageIds.has('page-1'));
});
test('native Claude child without admitted pages keeps the plain string prompt',async t=>{
 const f=fixture(t,{kind:'claude',model:'claude-opus-5-5',imageInput:true,nativePages:()=>[]});
 await f.session.turn({prompt:'Plain prompt',timeoutMs:300});
 assert.equal(f.writes.find(x=>x.type==='user').message.content,'Plain prompt');
});
