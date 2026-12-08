import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {AgySession} from '../src/runtime/delegation/agy-session.ts';
const fixture=fileURLToPath(new URL('./fixtures/agy-persistent-child.mjs',import.meta.url));

test('work-scoped cancelAll preserves another conversation mailbox and applies after reopening',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-mailbox-scope-'));
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('first-work');authority.create('other-work');
 const grant={id:'shared',maxCalls:6,expiresAt:Date.now()+60000,models:{'gemini-3.8-flash-medium':'google'},
  timeoutMs:1000,executable:process.execPath,cwd:dir};
 const run=async()=>({state:'completed',response:'candidate',conversationId:'01234567-89ab-cdef-0123-456789abcdef',
  numTurns:1,usage:{total_tokens:4},wallMs:1,stdout:'',stderr:'',exitCode:0});
 const path=join(dir,'agy.sqlite'),a={workId:'first-work',revision:1},b={workId:'other-work',revision:1};
 const attempt=(id,binding,previousRequestId)=>({id,binding,previousRequestId,model:'gemini-3.8-flash-medium',prompt:'bounded'});
 let first=new AgyWorker(path,authority,grant,()=>true,run,Date.now,{ownerWorkId:a.workId});
 const other=new AgyWorker(path,authority,grant,()=>true,run,Date.now,{ownerWorkId:b.workId});
 try{
  await first.dispatch(attempt('first-parent',a));await other.dispatch(attempt('other-parent',b));
  first.message(attempt('first-next',a,'first-parent'));other.message(attempt('other-next',b,'other-parent'));
  await first.cancelAll();assert.equal(first.queued('first-next',a).state,'cancelled');
  assert.equal(other.queued('other-next',b).state,'queued');
  first.message(attempt('after-reopen',a,'first-parent'));first.close();
  first=new AgyWorker(path,authority,grant,()=>true,run,Date.now,{ownerWorkId:a.workId});
  await first.cancelAll();assert.equal(first.queued('after-reopen',a).state,'cancelled');
  assert.equal(other.queued('other-next',b).state,'queued');assert.equal(first.attempts().length,2);
  assert.throws(()=>first.message(attempt('foreign-next',b,'other-parent')),/outside-owned-work/);
  await assert.rejects(first.dispatch(attempt('foreign-send',b)),/outside-owned-work/);
  await assert.rejects(first.cancel('other-parent',b),/outside-owned-work/);
  await assert.rejects(first.cancel('other-parent',a),/outside-current-work/);
  assert.equal(other.queued('other-next',b).state,'queued');
  first.message(attempt('shutdown-next',a,'first-parent'));await first.shutdown();
  first=new AgyWorker(path,authority,grant,()=>true,run,Date.now,{ownerWorkId:a.workId});
  assert.equal(first.queued('shutdown-next',a).state,'cancelled');
  assert.equal(other.queued('other-next',b).state,'queued');assert.equal(first.attempts().length,2);
 }finally{await first.shutdown();await other.shutdown();authority.close();assert.ok(dir.startsWith(join(tmpdir(),'mira-mailbox-scope-')));rmSync(dir,{recursive:true,force:true});}
});

for(const method of ['cancel','cancelAll'])test(`${method} prevents a queued successor when cancellation races a completed result`,async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-cancel-mailbox-'));
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 const binding={workId:'work',revision:1},calls=[];
 const complete={state:'completed',response:'candidate',conversationId:'01234567-89ab-cdef-0123-456789abcdef',
  numTurns:1,usage:{total_tokens:4},wallMs:1,stdout:'',stderr:'',exitCode:0};
 const grant={id:'test',maxCalls:4,expiresAt:Date.now()+60000,models:{'gemini-3.8-flash-medium':'google'},
  timeoutMs:1000,executable:process.execPath,cwd:dir};
 const worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,async({requestId,signal})=>{
  calls.push(requestId);if(requestId!=='first')return {...complete,numTurns:2};
  return new Promise(resolve=>{const done=()=>resolve(complete);signal.addEventListener('abort',done,{once:true});if(signal.aborted)done();});
 });
 try{
  worker.launch({id:'first',binding,model:'gemini-3.8-flash-medium',prompt:'bounded'});
  worker.message({id:'next',binding,model:'gemini-3.8-flash-medium',prompt:'queued supplement',previousRequestId:'first'});
  if(method==='cancel')await worker.cancel('first',binding);else await worker.cancelAll();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['first']);assert.equal(worker.queued('next',binding).state,'cancelled');
  assert.equal(worker.inspect('first').state,'completed');assert.equal(worker.attempts().length,1);
 }finally{await worker.shutdown();authority.close();assert.ok(dir.startsWith(join(tmpdir(),'mira-cancel-mailbox-')));rmSync(dir,{recursive:true,force:true});}
});

test('candidate source isolation, durable mailbox continuation, events and rule withdrawal fencing',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-persist-')),root=dir+'-candidates';
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 const binding={workId:'work',revision:1};let applied=[{id:'reviewed',revision:1}],spawns=0;
 const source='original source';let currentSource=source,sourceReads=0;const beforeHash=createHash('sha256').update(source).digest('hex');
 const grant={id:'test',maxCalls:8,expiresAt:Date.now()+60000,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:3000,
  executable:process.execPath,cwd:dir,persistent:true,mode:'accept-edits',candidateWorkspace:{root}};
 const settings={prepare:a=>({prompt:a.prompt,applied}),candidateSources:()=>{sourceReads++;return [{path:'src/source.txt',content:currentSource,beforeHash:createHash('sha256').update(currentSource).digest('hex')}];},
  createSession:options=>new AgySession(options,(file,args,opts)=>{spawns++;return spawn(file,[fixture,...args],opts);})};
 let worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,undefined,Date.now,settings);
 const attempt=(id,prompt,previousRequestId)=>({id,prompt,previousRequestId,binding,model:'gemini-3.8-flash-medium',files:['src/source.txt']});
 try{
  worker.launch(attempt('first','hello'));
  assert.equal(worker.message(attempt('second','correction','first')).state,'queued');
  assert.equal(worker.queued('second',binding).state,'queued');assert.equal(worker.progress('first',binding).mailbox.queued,1);
  worker.message(attempt('more','another supplement','first'));
  worker.message(attempt('cancelled-message','unused input','first'));
  assert.equal((await worker.cancel('cancelled-message',binding)).state,'cancelled');
  await worker.collect('first',binding,3000);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await worker.collect('second',binding,3000)).state,'completed');assert.equal(spawns,1);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await worker.collect('more',binding,3000)).state,'completed');assert.equal(spawns,1);
  const candidate=worker.candidate('more',binding);assert.equal(candidate.baseHashes['src/source.txt'],beforeHash);
  assert.equal(readFileSync(join(candidate.root,'src/source.txt'),'utf8'),source);
  assert.match(readFileSync(join(candidate.root,'.agents/agents/mira-child.md'),'utf8'),/commandExecutionPolicy: off/);
  writeFileSync(join(candidate.root,'src/source.txt'),'candidate edit');
  assert.throws(()=>worker.candidateFile('more',binding,'src/source.txt'),/changed-after-result/);
  writeFileSync(join(candidate.root,'src/source.txt'),source);
  assert.equal(worker.candidateFile('more',binding,'src/source.txt').content,source);
  assert.deepEqual(worker.sourceManifest('more',binding),[{path:'src/source.txt',hash:beforeHash}]);
  authority.create('other-work');
  assert.throws(()=>worker.sourceManifest('more',{workId:'other-work',revision:1}),/outside-current-work/);
  assert.throws(()=>worker.candidateFile('more',binding,'../outside'),/outside-scope/);
  assert.equal(worker.events('second',binding).some(e=>e.event.event==='usage-observation'),true);
  currentSource='changed production';const reads=sourceReads;
  assert.deepEqual(worker.sourceManifest('more',binding),[{path:'src/source.txt',hash:beforeHash}]);
  await worker.dispatch(attempt('first','hello'));assert.equal(sourceReads,reads);assert.equal(spawns,1);
  await worker.dispatch(attempt('independent','separate'));
  const separate=worker.candidate('independent',binding);
  writeFileSync(join(separate.root,'.agents/agents/mira-child.md'),'broadened permissions');
  const tampered=await worker.dispatch(attempt('tampered','next','independent'));
  assert.equal(tampered.state,'not-started');assert.equal(tampered.reason,'agy-candidate-policy-changed');assert.equal(spawns,2);
  applied=[];await assert.rejects(worker.dispatch(attempt('third','withdrawn','more')),/rules-changed/);assert.equal(spawns,2);
  await worker.closeIdle();worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,undefined,Date.now,settings);
  await assert.rejects(worker.dispatch(attempt('third','withdrawn','more')),/rules-changed/);assert.equal(spawns,2);
 }finally{await worker.shutdown();authority.close();rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});
test('candidate reads require latest completed turn and hashes captured at its result boundary',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-candidate-receipt-')),root=dir+'-candidates';
 const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');const binding={workId:'work',revision:1};
 const grant={id:'snapshot',maxCalls:5,expiresAt:Date.now()+60000,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:3000,
  executable:process.execPath,cwd:dir,persistent:true,candidateWorkspace:{root}};
 const settings={candidateSources:()=>[{path:'src/source.txt',content:'v1',beforeHash:createHash('sha256').update('v1').digest('hex')}],
  createSession:o=>new AgySession(o,(file,args,opts)=>spawn(file,[fixture,...args],opts))};
 const worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,undefined,Date.now,settings);
 const attempt=(id,prompt,previousRequestId)=>({id,prompt,previousRequestId,binding,model:'gemini-3.8-flash-medium'});
 try{
  await worker.dispatch(attempt('A','normal'));assert.equal(worker.candidateFile('A',binding,'src/source.txt').content,'v1');
  await worker.dispatch(attempt('B','write-v2','A'));assert.throws(()=>worker.candidateFile('A',binding,'src/source.txt'),/superseded/);
  assert.equal(worker.candidateFile('B',binding,'src/source.txt').content,'v2');
  const candidate=worker.candidate('B',binding);writeFileSync(join(candidate.root,'src/source.txt'),'outside edit');
  assert.throws(()=>worker.candidateFile('B',binding,'src/source.txt'),/changed-after-result/);
  writeFileSync(join(candidate.root,'src/source.txt'),'v2');
  assert.equal((await worker.dispatch(attempt('C','write-v3-unknown','B'))).state,'unconfirmed');
  assert.equal(readFileSync(join(candidate.root,'src/source.txt'),'utf8'),'v3');
  for(const id of ['A','B','C'])assert.throws(()=>worker.candidateFile(id,binding,'src/source.txt'),/superseded|not-completed/);
  const partial=worker.partialCandidateFile('C',binding,'src/source.txt');assert.equal(partial.content,'v3');
  assert.equal(partial.usableForPublication,false);assert.equal(partial.state,'unconfirmed');
  assert.throws(()=>worker.partialCandidateFile('B',binding,'src/source.txt'),/stopped-unconfirmed/);
  assert.throws(()=>worker.partialCandidateFile('C',binding,'../outside'),/outside-scope/);
  assert.throws(()=>worker.partialCandidateFile('C',binding,'.agents/agents/mira-child.md'),/outside-scope/);
  assert.equal(worker.inspect('C').state,'unconfirmed');assert.equal(worker.attempts().length,3);
  assert.throws(()=>worker.launch(attempt('D','no retry')),/reconciliation/);
 }finally{await worker.shutdown();authority.close();rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});
test('late contradictory result reopens shared pool hold; graceful idle close preserves completed receipts',{timeout:10000},async()=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-late-'));const authority=new WorkAuthority(join(dir,'work.sqlite'));authority.create('work');
 const binding={workId:'work',revision:1};const grant={id:'late',maxCalls:5,expiresAt:Date.now()+60000,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:3000,
  executable:process.execPath,cwd:dir,persistent:true};
 let child,resolveFault;const children=[],childClosures=[];
 const fault=new Promise(resolve=>{resolveFault=resolve;});
 class ObservedSession extends AgySession{
  onFault(handler){super.onFault(reason=>{handler(reason);resolveFault(reason);});}
 }
 const settings={createSession:o=>new ObservedSession(o,(file,args,opts)=>{
  child=spawn(file,[fixture,...args],{...opts,stdio:['pipe','pipe','pipe','ipc']});
  children.push(child);
  childClosures.push(new Promise(resolve=>child.once('close',resolve)));return child;
 })};
 let worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,undefined,Date.now,settings);
 const attempt=(id,prompt)=>({id,prompt,binding,model:'gemini-3.8-flash-medium'});
 try{
  await worker.dispatch(attempt('good','normal'));await worker.closeIdle();
  worker=new AgyWorker(join(dir,'agy.sqlite'),authority,grant,()=>true,undefined,Date.now,settings);
  assert.equal(worker.inspect('good').state,'completed');
  await worker.dispatch(attempt('late','late-duplicate'));
  assert.equal(worker.inspect('late').state,'completed');
  child.send('emit-late-result');await fault;
  assert.equal(worker.inspect('late').state,'unconfirmed');assert.match(worker.inspect('late').result.stderr,/Late transport fault/);
  await assert.rejects(worker.dispatch(attempt('blocked','no retry')),/reconciliation/);
  assert.equal(worker.resources().totalHeld,1);
 }finally{
  await worker.shutdown();for(const process of children)process.ref();
  await Promise.all(childClosures);authority.close();rmSync(dir,{recursive:true,force:true});
 }
});
