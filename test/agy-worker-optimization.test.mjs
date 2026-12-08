import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {candidateSnapshot} from '../src/runtime/delegation/agent-workers.ts';

const model='gemini-3.8-flash-medium',binding={workId:'work',revision:1};
const hash=x=>createHash('sha256').update(x).digest('hex');
const completed={state:'completed',conversationId:'01234567-89ab-cdef-0123-456789abcdef',response:'done',numTurns:1,
 usage:{total_tokens:1},wallMs:1,stdout:'',stderr:'',exitCode:0};

test('preparations release rejected, replayed and concurrent turns without losing durable source identity',async()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'mira-preparation-lifetime-'));const source=join(dir,'source');fs.mkdirSync(source);
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 const grant={id:'g',expiresAt:Date.now()+60000,maxCalls:8,maxConcurrent:2,models:{[model]:'google'},
  timeoutMs:3000,executable:process.execPath,cwd:source,persistent:true,candidateWorkspace:{root:join(dir,'candidates')}};
 const pending=new Map(),sourceArrays=[],seen=[],workerPath=join(dir,'worker.sqlite');let sourceCalls=0;
 const settings={candidateSources:attempt=>{sourceCalls++;const content='source for '+attempt.id;
  const sources=[{path:'input.txt',content,beforeHash:hash(content)}];sourceArrays.push(sources);return sources;},
  createSession:options=>({available:true,busy:false,onEvent(){},onFault(){},localExecution(){return {state:'stopped'}},async close(){return {state:'stopped'}},
   turn:input=>{seen.push({id:input.requestId,content:fs.readFileSync(join(options.cwd,'input.txt'),'utf8')});
    return new Promise(resolve=>pending.set(input.requestId,resolve));}})};
 let worker=new AgyWorker(workerPath,authority,grant,()=>true,undefined,Date.now,settings);
 const attempt=id=>({id,binding,model,prompt:'bounded'});
 try{
  const first=worker.dispatch(attempt('first'));worker.launch(attempt('second'));
  await assert.rejects(worker.dispatch(attempt('busy')),/pool-busy/);
  assert.throws(()=>worker.launch(attempt('busy-launch')),/pool-busy/);
  assert.equal(worker.preparations.size,0,'only the synchronous preparation handoff may retain source arrays');
  assert.deepEqual(seen,[{id:'first',content:'source for first'},{id:'second',content:'source for second'}]);
  assert.deepEqual(sourceArrays.map(a=>a.length),[1,1,1,1],'caller-owned arrays remain intact');
  pending.get('first')(completed);pending.get('second')({...completed,conversationId:'fedcba98-7654-3210-fedc-ba9876543210'});
  await first;await worker.collect('second',binding,1000);
  assert.equal(worker.preparations.size,0);
  assert.deepEqual(worker.sourceManifest('first',binding),[{path:'input.txt',hash:hash('source for first')}]);
  const reads=sourceCalls;assert.equal((await worker.dispatch(attempt('first'))).state,'completed');
  assert.equal(worker.launch(attempt('first')).state,'completed');
  assert.equal(sourceCalls,reads);assert.equal(seen.length,2);assert.equal(worker.preparations.size,0);
  await worker.closeIdle();
  worker=new AgyWorker(workerPath,authority,grant,()=>true,undefined,Date.now,{...settings,candidateSources:()=>{throw Error('replay must use durable source')}});
  assert.equal((await worker.dispatch(attempt('first'))).state,'completed');assert.equal(worker.preparations.size,0);
  assert.deepEqual(worker.sourceManifest('first',binding),[{path:'input.txt',hash:hash('source for first')}]);
 }finally{for(const done of pending.values())done(completed);await worker.shutdown();authority.close();
  assert.ok(dir.startsWith(join(tmpdir(),'mira-preparation-lifetime-')));fs.rmSync(dir,{recursive:true,force:true});}
});

test('source size precheck cannot replace the actual byte cap when metadata is stale',async()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'mira-source-size-race-'));const source=join(dir,'source');fs.mkdirSync(source);
 const oversized=join(source,'large.txt');fs.writeFileSync(oversized,Buffer.alloc(1024*1024+1,120));
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');let sessions=0;
 const grant={id:'g',expiresAt:Date.now()+60000,maxCalls:1,models:{[model]:'google'},timeoutMs:1000,
  executable:process.execPath,cwd:source,persistent:true,candidateWorkspace:{root:join(dir,'candidates'),sources:['large.txt']}};
 const original=fs.statSync;
 fs.statSync=function(path,...args){const s=original.call(this,path,...args);return resolve(String(path))===oversized?{...s,size:0}:s;};syncBuiltinESMExports();
 const worker=new AgyWorker(join(dir,'worker.sqlite'),authority,grant,()=>true,undefined,Date.now,{createSession:()=>{sessions++;throw Error('must not start')}});
 try{
  const result=await worker.dispatch({id:'oversize',binding,model,prompt:'bounded'});
  assert.equal(result.state,'not-started');assert.match(result.reason,/candidate-source-too-large/);assert.equal(sessions,0);
  assert.equal(worker.preparations.size,0);
  assert.throws(()=>candidateSnapshot(source,1024*1024),/review-candidate-too-large/);
 }finally{fs.statSync=original;syncBuiltinESMExports();await worker.shutdown();authority.close();
  assert.ok(dir.startsWith(join(tmpdir(),'mira-source-size-race-')));fs.rmSync(dir,{recursive:true,force:true});}
});

test('review snapshot keeps exact-size files and enforces cumulative bytes even with stale sizes',()=>{
 const dir=fs.mkdtempSync(join(tmpdir(),'mira-review-size-race-'));const original=fs.statSync;
 try{
  fs.writeFileSync(join(dir,'one.txt'),'a'.repeat(60));fs.writeFileSync(join(dir,'two.txt'),'b'.repeat(60));
  const exact=candidateSnapshot(dir,120);assert.deepEqual(exact.map(f=>f.content.length),[60,60]);
  assert.deepEqual(exact.map(f=>f.sha256),[hash('a'.repeat(60)),hash('b'.repeat(60))]);
  fs.statSync=function(path,...args){const s=original.call(this,path,...args);return String(path).startsWith(dir)?{...s,size:0}:s;};syncBuiltinESMExports();
  assert.throws(()=>candidateSnapshot(dir,100),/review-candidate-too-large/);
 }finally{fs.statSync=original;syncBuiltinESMExports();assert.ok(dir.startsWith(join(tmpdir(),'mira-review-size-race-')));fs.rmSync(dir,{recursive:true,force:true});}
});
