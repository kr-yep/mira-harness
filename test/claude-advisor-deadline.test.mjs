import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {NativeAdvisorWorker,advisorGrantPolicy} from '../scripts/advisor.mjs';
import {claudeAdvisorConnection,executeClaudeAdvisorNative} from '../scripts/claude-advisor-transport.mjs';
import {parseClaudeAdvisorResult} from '../scripts/claude-advisor-result.mjs';

const model='claude-opus-5-5';
const response=()=>({type:'result',subtype:'success',is_error:false,result:'delayed bounded advice',num_turns:1,
  session_id:'00000000-0000-4000-8000-000000000001',modelUsage:{[model]:{}},
  usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0}});
const request=(extra={})=>({model,thinking:'xhigh',prompt:'fixture only',timeoutMs:3000,...extra});
function fixtureRoute(script){
  let sends=0;
  const route=claudeAdvisorConnection(process.execPath,{execute:(args,options)=>{
    if(args[0]==='auth')return Promise.resolve({exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty'})});
    sends++;return executeClaudeAdvisorNative(process.execPath,['-e',script],options);
  }});
  return {...route,get sends(){return sends;}};
}
function setup(t,route,grantExtra={}){
  const root=mkdtempSync(join(tmpdir(),'mira-native-deadline-'));
  const authority=new WorkAuthority(join(root,'work.sqlite')),work=authority.create('native-fixture');
  const binding={workId:work.id,revision:work.revision};
  const grant=advisorGrantPolicy({id:'native-deadline-fixture',provider:'anthropic',transport:'claude-cli',models:{[model]:['xhigh']},expiresAt:Date.now()+60000,maxCalls:2,maxConcurrent:1,timeoutMs:3000,...grantExtra});
  let worker=new NativeAdvisorWorker(join(root,'workers.sqlite'),authority,grant,()=>true,route.run);
  t.after(async()=>{await worker.shutdown();authority.close();assert.ok(root.startsWith(join(tmpdir(),'mira-native-deadline-')));rmSync(root,{recursive:true,force:true});});
  return {get worker(){return worker;},binding,attempt:{id:'one',binding,model,thinking:'xhigh',prompt:'fixture only'},
    async reopen(){await worker.shutdown();worker=new NativeAdvisorWorker(join(root,'workers.sqlite'),authority,grant,()=>true,route.run);}};
}

test('short observation does not cancel delayed native result; exact durable replay never resends',async t=>{
  const route=fixtureRoute(`setTimeout(()=>process.stdout.write(${JSON.stringify(JSON.stringify(response()))}),250)`);
  const f=setup(t,route);f.worker.launch(f.attempt);
  const observed=await f.worker.collect('one',f.binding,20);
  assert.equal(observed.state,'running');assert.equal(observed.ownedHere,true);
  while(f.worker.ticket('one',f.binding).ownedHere)await f.worker.collect('one',f.binding,1000);
  const result=f.worker.inspect('one').result;
  assert.equal(result.state,'completed');assert.equal(result.nativeExecution.cause,'result-validated');
  assert.equal(result.nativeExecution.closed,true);assert.equal(result.nativeExecution.localState,'stopped');
  assert.ok(Number.isInteger(result.nativeExecution.pid));assert.equal(route.sends,1);
  f.worker.launch(f.attempt);assert.equal(route.sends,1);
});
test('authorized native timeout reaps child and retains bounded partial stdout/stderr and cause',async t=>{
  const route=fixtureRoute("process.stdout.write('partial stdout');process.stderr.write('partial stderr');setTimeout(()=>{},10000)");
  const f=setup(t,route,{timeoutMs:400});f.worker.launch(f.attempt);
  while(f.worker.ticket('one',f.binding).ownedHere)await f.worker.collect('one',f.binding,1000);
  const result=f.worker.inspect('one').result;
  assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'advisor-cli-caller-timeout');
  assert.match(result.stdout,/partial stdout/);assert.match(result.stderr,/partial stderr/);
  assert.equal(result.nativeExecution.cause,'caller-timeout');assert.equal(result.nativeExecution.closed,true);
  assert.equal(result.nativeExecution.localExecution.state,'stopped');
  assert.ok(result.nativeExecution.stopRequestedAt>=result.nativeExecution.spawnObservedAt);
  assert.ok(Object.hasOwn(result.nativeExecution,'processCreateTimeUtc'));
  await f.reopen();assert.equal(f.worker.inspect('one').result.stdout,result.stdout);assert.deepEqual(f.worker.inspect('one').result.nativeExecution,result.nativeExecution);
  assert.equal(f.worker.launch(f.attempt).state,'unconfirmed');assert.equal(route.sends,1);
  assert.throws(()=>f.worker.launch({...f.attempt,id:'another'}),/needs-reconciliation/);
});
test('native process error and output limit preserve explicit bounded evidence',async()=>{
  const missing=await executeClaudeAdvisorNative(join(tmpdir(),'does-not-exist-native-cli.exe'),[],{input:'fixture',timeoutMs:1000,env:{}});
  assert.equal(missing.nativeExecution.cause,'process-error');assert.equal(missing.nativeExecution.processErrorCode,'ENOENT');assert.equal(missing.nativeExecution.closed,true);
  const result=await fixtureRoute("process.stdout.write('x'.repeat(3*1024*1024));setTimeout(()=>{},10000)").run(request());
  assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'advisor-cli-output-limit');
  assert.ok(Buffer.byteLength(result.stdout)<=65536);assert.equal(result.nativeExecution.closed,true);assert.equal(result.outputCapture.stdoutTruncated,true);
  const unicode=parseClaudeAdvisorResult('a'+'中'.repeat(30000),{stderr:'😀'.repeat(20000),preserveRaw:true});
  assert.ok(Buffer.byteLength(unicode.stdout)<=65536);assert.ok(Buffer.byteLength(unicode.stderr)<=65536);
  assert.equal(unicode.stdout.includes('\ufffd'),false);assert.equal(unicode.stderr.includes('\ufffd'),false);
});
test('explicit user abort is distinct from caller timeout and preserves received output',async()=>{
  const controller=new AbortController();
  const route=fixtureRoute("process.stdout.write('before abort');setTimeout(()=>{},10000)");
  const pending=route.run(request({signal:controller.signal}));setTimeout(()=>controller.abort(),400);
  const result=await pending;assert.equal(result.state,'unconfirmed');assert.equal(result.reason,'advisor-cli-user-abort');
  assert.match(result.stdout,/before abort/);assert.equal(result.nativeExecution.cause,'user-abort');assert.equal(result.nativeExecution.closed,true);
});
test('malformed, missing usage and nonzero exit retain evidence without becoming success',async()=>{
  for(const [script,reason,cause] of [
    ["process.stdout.write('{bad');process.stderr.write('diagnostic')",'parse_error','malformed-result'],
    [`const r=${JSON.stringify(response())};delete r.usage;process.stdout.write(JSON.stringify(r))`,'invalid_usage','result-validation'],
    [`process.stdout.write(${JSON.stringify(JSON.stringify(response()))});process.exitCode=3`,'exit_nonzero','process-exit']]){
    const result=await fixtureRoute(script).run(request());assert.equal(result.state,'unconfirmed');assert.equal(result.reason,reason);
    assert.equal(result.nativeExecution.cause,cause);assert.ok(result.stdout.length);assert.equal(result.nativeExecution.closed,true);
  }
});
for(const [selected,effort] of [[model,'xhigh'],['claude-fable-5-2','high']])test(`${selected} long profile is explicit native-only; legacy ceilings and call limits remain unchanged`,async()=>{
  const authority=new WorkAuthority(':memory:');authority.create('w');
  const grant={id:'long-profile',provider:'anthropic',transport:'claude-cli',models:{[selected]:[effort]},expiresAt:Date.now()+10000,maxCalls:1,maxConcurrent:1,timeoutMs:600000,deadlineProfile:'claude-advisor-long-v1'};
  const policy=advisorGrantPolicy(grant),run=async()=>({state:'unconfirmed',wallMs:0,stdout:'',stderr:'',exitCode:null});
  const worker=new NativeAdvisorWorker(':memory:',authority,policy,()=>true,run);
  assert.equal(worker.resources().maximumTimeoutMs,600000);assert.equal(worker.resources().maxCalls,1);worker.close();
  const upper=new NativeAdvisorWorker(':memory:',authority,advisorGrantPolicy({...grant,timeoutMs:1800000}),()=>true,run);
  assert.equal(upper.resources().maximumTimeoutMs,1800000);upper.close();
  assert.throws(()=>new SubscriptionWorker(':memory:',authority,policy,()=>true,run),/deadline-profile/);
  for(const change of [{deadlineProfile:undefined},{deadlineProfile:'agy-long-v1'},{transport:undefined},{provider:'google'},{models:{other:['xhigh']}},{maxConcurrent:2}])
    assert.throws(()=>{const p=advisorGrantPolicy({...grant,...change});const w=new NativeAdvisorWorker(':memory:',authority,p,()=>true,run);w.close();});
  assert.throws(()=>new NativeAdvisorWorker(':memory:',authority,advisorGrantPolicy({...grant,timeoutMs:1800001}),()=>true,run),/grant/);
  assert.throws(()=>new NativeAdvisorWorker(':memory:',authority,{...policy,models:{[model]:'google'}},()=>true,run),/deadline-profile/);
  authority.close();
});
