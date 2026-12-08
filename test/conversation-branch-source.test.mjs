import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {AgyWorker} from '../src/runtime/delegation/agy-worker.ts';
import {AgySession} from '../src/runtime/delegation/agy-session.ts';
import {OwnedAgyProcess} from '../src/runtime/delegation/agy-local-process.ts';
import {branchSourceBlockers} from '../src/runtime/main/branch-source.ts';
const clean=()=>({binding:{workId:'work',revision:1},calls:[],workers:[],queuedWorkers:[],idleProcesses:[],unknownProcesses:[],
  documents:{unresolved:false,operations:[]},unknownRequests:[],historyReady:true});

test('Windows owned close terminates a real parent and its idle Node child', {skip:process.platform!=='win32',timeout:15000},async t=>{
  // Qualification fixture only. Both processes self-expire even if this test fails.
  const leaf="setTimeout(()=>process.exit(0),12000);setInterval(()=>{},1000);";
  const code=`const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e',${JSON.stringify(leaf)}],{stdio:'ignore',windowsHide:true});
    child.once('spawn',()=>console.log(JSON.stringify({pid:child.pid})));setTimeout(()=>process.exit(0),12000);setInterval(()=>{},1000);`;
  const child=spawn(process.execPath,['-e',code],{stdio:'pipe',windowsHide:true}),owned=new OwnedAgyProcess(child);
  t.after(async()=>{await owned.stop();});
  const pid=await new Promise((resolve,reject)=>{
    let output='';const timer=setTimeout(()=>reject(Error('fixture-start-timeout')),5000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.stdout.on('data',bytes=>{output+=bytes.toString();if(output.includes('\n')){clearTimeout(timer);resolve(JSON.parse(output.trim()).pid);}});
  });
  assert.ok(Number.isInteger(pid)&&pid>0);assert.doesNotThrow(()=>process.kill(pid,0));
  const [first,second]=await Promise.all([owned.stop(),owned.stop()]);
  assert.deepEqual(first,second,'concurrent close calls share the owned termination');
  assert.equal(first.state,'stopped');assert.equal(first.evidence,'child-close');
  assert.equal(first.termination.method,'taskkill-tree');assert.equal(first.termination.state,'succeeded');
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});
test('source admission separates completed history from unknown, queued and incomplete effects',()=>{
  const source={...clean(),calls:[{id:'old',state:'completed'}],workers:[{id:'child',state:'completed'}]};
  assert.deepEqual(branchSourceBlockers(source),[]);
  for(const [field,value] of Object.entries({calls:[{id:'old',state:'reconciled-sent-unknown'}],workers:[{id:'old',state:'future-state'}],
    active:{requestId:'input',finished:false},queuedWorkers:['next'],idleProcesses:['session'],unknownProcesses:['orphan'],
    documents:{unresolved:true,operations:[]},
    unknownRequests:['request'],historyReady:false}))assert.ok(branchSourceBlockers({...source,[field]:value}).length,field);
  assert.deepEqual(branchSourceBlockers({...source,idleProcesses:['idle']},true),[]);
  assert.ok(branchSourceBlockers({...source,unknownProcesses:['unknown']},true).length);
});
function native(t,{lateResultDuringClose=false}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-branch-native-')),path=join(root,'agy.sqlite');
  const authority=new WorkAuthority(join(root,'work.sqlite'));authority.create('work');
  const grant={id:'branch-native',expiresAt:Date.now()+60000,maxCalls:5,models:{'gemini-3.8-flash-medium':'google'},timeoutMs:3000,
    executable:process.execPath,cwd:root,persistent:true};
  let spawns=0;const fixture=fileURLToPath(new URL('./fixtures/agy-branch-session-child.mjs',import.meta.url));
  const settings={ownerWorkId:'work',createSession:options=>new AgySession(options,(file,args,opts)=>{
    spawns++;return spawn(file,[fixture,...args],{...opts,stdio:['pipe','pipe','pipe','ipc']});
  },lateResultDuringClose?{terminate(child,done){
    // Inject through the real child stream after close() begins, before its close receipt.
    child.stdout.once('data',()=>setImmediate(()=>done(child.kill('SIGKILL')?null:Error('fixture-kill-failed'))));
    child.send('late-result');
  }}:{})};
  let worker=new AgyWorker(path,authority,grant,()=>true,undefined,Date.now,settings);
  t.after(async()=>{await worker.shutdown();authority.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-branch-native-'));rmSync(root,{recursive:true,force:true});});
  return {path,settings,grant,authority,get spawns(){return spawns;},get worker(){return worker;},
    attempt:(id,prompt='hello',previousRequestId)=>({id,prompt,previousRequestId,binding:{workId:'work',revision:1},model:'gemini-3.8-flash-medium'}),
    async reopen(){await worker.closeIdle();worker=new AgyWorker(path,authority,grant,()=>true,undefined,Date.now,settings);}};
}
test('branch drains the actual idle child once; process-generation proof survives reopen without inference',async t=>{
  const f=native(t),result=await f.worker.dispatch(f.attempt('first'));
  assert.equal(result.state,'completed');assert.equal(result.localExecution.state,'running');assert.ok(result.localExecution.executorId);
  assert.equal(f.worker.branchLifecycle('work').idle.length,1);
  await f.worker.closeIdleForBranch('work');assert.deepEqual(f.worker.branchLifecycle('work'),{queued:[],idle:[],unknown:[]});
  assert.equal(f.worker.inspect('first').result.localExecution.state,'running','original receipt is not rewritten');
  await f.reopen();assert.deepEqual(f.worker.branchLifecycle('work'),{queued:[],idle:[],unknown:[]});
  assert.equal(f.spawns,1);assert.equal(f.worker.resources().counted,1);
  const next=await f.worker.dispatch(f.attempt('next','a deliberate new turn','first'));
  assert.equal(next.state,'completed',JSON.stringify({state:next.state,reason:next.reason}));
  assert.equal(f.spawns,2);await f.worker.closeIdleForBranch('work');
  assert.deepEqual(f.worker.branchLifecycle('work'),{queued:[],idle:[],unknown:[]});
});
test('branch refuses queued successor without cancelling it or releasing its original attempt',async t=>{
  const f=native(t);await f.worker.dispatch(f.attempt('first'));
  f.worker.message(f.attempt('next','later','first'));
  await assert.rejects(f.worker.closeIdleForBranch('work'),/native-work-unsettled/);
  assert.equal(f.worker.queued('next',{workId:'work',revision:1}).state,'queued');
  assert.equal(f.worker.resources().counted,1);assert.equal(f.spawns,1);
});
test('a stopped different process cannot certify an orphan with the same provider conversation id',async t=>{
  const f=native(t);const first=await f.worker.dispatch(f.attempt('first'));await f.worker.closeIdleForBranch('work');await f.reopen();
  const db=new DatabaseSync(f.path);try{
    db.prepare('UPDATE agy_attempts SET result=? WHERE id=?').run(JSON.stringify({...first,localExecution:{...first.localExecution,executorId:'different-process'}}),'first');
  }finally{db.close();}
  assert.deepEqual(f.worker.branchLifecycle('work').unknown,['first']);
  await assert.rejects(f.worker.closeIdleForBranch('work'),/native-work-unsettled/);assert.equal(f.spawns,1);
});

test('late duplicate during idle shutdown remains unknown and cannot qualify a branch',async t=>{
  const f=native(t,{lateResultDuringClose:true});
  assert.equal((await f.worker.dispatch(f.attempt('first'))).state,'completed');
  await assert.rejects(f.worker.closeIdleForBranch('work'),/branch-native-work-unsettled/);
  assert.equal(f.worker.inspect('first').state,'unconfirmed');
  assert.equal(f.worker.resources().counted,1);assert.equal(f.spawns,1);
  await f.reopen();assert.equal(f.worker.inspect('first').state,'unconfirmed');
  await assert.rejects(f.worker.closeIdleForBranch('work'),/branch-native-work-unsettled/);
});
