import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {claudeAdvisorConnection,claudeAdvisorProfile} from '../scripts/claude-advisor-transport.mjs';
import {advisorGrantPolicy} from '../scripts/advisor.mjs';
import {advisorCommand} from '../scripts/advisor.mjs';
const model='claude-opus-5-5';
function fixture(t,fail=false,selected=model){
  const thinking=claudeAdvisorProfile(selected).thinking;
  const root=mkdtempSync(join(tmpdir(),'mira-advisor-cli-')),directory=join(root,'store'),packet=join(root,'packet.json'),grant=join(root,'grant.json');
  const data={requestId:'question-1',question:'Is this supported?',reason:'milestone review',task:'bounded task',acceptance:['source grounded'],sources:[{name:'fixture',text:'evidence',sha256:createHash('sha256').update('evidence').digest('hex')}]};
  writeFileSync(packet,JSON.stringify(data));writeFileSync(grant,JSON.stringify({id:'cli-test',provider:'anthropic',transport:'claude-cli',models:{[selected]:[thinking]},expiresAt:Date.now()+60000,maxCalls:2,timeoutMs:1000,maxConcurrent:1}));
  let calls=0,authCalls=0;
  const deps={connection:(_cli,options)=>claudeAdvisorConnection(process.execPath,{...options,execute:async args=>{
    if(args[0]==='auth'){authCalls++;return {exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email:'PRIVATE'})};}
    calls++;if(fail)throw Error('SECRET');
    return {exitCode:0,stdout:JSON.stringify({type:'result',subtype:'success',is_error:false,result:'advice',num_turns:1,
      session_id:'00000000-0000-4000-8000-000000000001',modelUsage:{[selected]:{}},
      usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0}})};
  }})};
  t.after(()=>rmSync(root,{recursive:true,force:true}));return {directory,packet,grant,data,deps,get calls(){return calls;},get authCalls(){return authCalls;}};
}
test('CLI freezes packet, replays completed request, reads response and rejects changed evidence',async t=>{
  const f=fixture(t);await advisorCommand('prepare',f,f.deps);assert.equal(f.calls,0);
  assert.equal((await advisorCommand('run',f,f.deps)).state,'completed');assert.equal(f.calls,1);
  assert.equal(f.authCalls,1);
  assert.equal((await advisorCommand('run',f,f.deps)).state,'completed');assert.equal(f.calls,1);
  assert.equal((await advisorCommand('read',{directory:f.directory,request:'question-1'},f.deps)).response,'advice');
  writeFileSync(f.packet,JSON.stringify({...f.data,question:'different question'}));await assert.rejects(advisorCommand('run',f,f.deps),/packet-changed/);assert.equal(f.calls,1);
  assert.ok(!readFileSync(join(f.directory,'packets','question-1.json'),'utf8').includes('SECRET'));
});
test('legacy Pi journals remain readable and cannot send or authenticate through either route',async t=>{
  const f=fixture(t);const policy=JSON.parse(readFileSync(f.grant,'utf8'));delete policy.transport;
  const {mkdirSync}=await import('node:fs');mkdirSync(f.directory,{recursive:true});mkdirSync(join(f.directory,'packets'));
  writeFileSync(join(f.directory,'grant.json'),JSON.stringify(policy,null,2)+'\n');
  writeFileSync(join(f.directory,'packets','question-1.json'),JSON.stringify(f.data));
  const authority=new WorkAuthority(join(f.directory,'work.sqlite')),work=authority.create('advisor-question-1');
  const binding={workId:work.id,revision:work.revision};
  const legacy=new SubscriptionWorker(join(f.directory,'workers.sqlite'),authority,advisorGrantPolicy(policy,{allowLegacy:true}),()=>true,
    async()=>({state:'unconfirmed',wallMs:1,stdout:'',stderr:'',exitCode:null,reason:'legacy-unknown'}));
  legacy.launch({id:'question-1',binding,model,thinking:'xhigh',prompt:'legacy request'});
  await legacy.collect('question-1',binding,1000);await legacy.shutdown();authority.close();
  const read=await advisorCommand('read',{directory:f.directory,request:'question-1'},f.deps);
  assert.equal(read.state,'unconfirmed');assert.equal(read.transport,'pi-legacy');assert.equal(read.reason,'legacy-unknown');
  await assert.rejects(advisorCommand('run',f,f.deps),/legacy-pi-store-read-only/);
  await assert.rejects(advisorCommand('prepare',f,f.deps),/immutable-record-conflict/);
  await assert.rejects(advisorCommand('prepare',{...f,grant:join(f.directory,'grant.json')},f.deps),/invalid-advisor-claude-cli-grant/);
  assert.equal(f.calls,0);assert.equal(f.authCalls,0);
});
test('expired native grants and retired Pi CLI flags cannot dispatch',async t=>{
  const f=fixture(t);await assert.rejects(advisorCommand('run',{...f,piCli:'pi.js'},f.deps),/pi-cli-retired/);
  const policy=JSON.parse(readFileSync(f.grant,'utf8'));policy.expiresAt=1;writeFileSync(f.grant,JSON.stringify(policy));
  await advisorCommand('prepare',f,f.deps);await assert.rejects(advisorCommand('run',f,f.deps),/expired/);
  assert.equal(f.calls,0);assert.equal(f.authCalls,0);
});
test('a distinct native request cannot exceed the original finite grant cap',async t=>{
  const f=fixture(t),policy=JSON.parse(readFileSync(f.grant,'utf8'));policy.maxCalls=1;
  writeFileSync(f.grant,JSON.stringify(policy));await advisorCommand('prepare',f,f.deps);
  assert.equal((await advisorCommand('run',f,f.deps)).state,'completed');
  writeFileSync(f.packet,JSON.stringify({...f.data,requestId:'question-2'}));await advisorCommand('prepare',f,f.deps);
  await assert.rejects(advisorCommand('run',f,f.deps));
  assert.equal(f.calls,1);assert.equal(f.authCalls,1);
});
test('unknown CLI restart never resends and grant updates cannot reset counted attempts',async t=>{
  const f=fixture(t,true);await advisorCommand('prepare',f,f.deps);
  assert.equal((await advisorCommand('run',f,f.deps)).state,'unconfirmed');assert.equal((await advisorCommand('run',f,f.deps)).state,'unconfirmed');assert.equal(f.calls,1);
  writeFileSync(f.packet,JSON.stringify({...f.data,requestId:'question-2'}));await advisorCommand('prepare',f,f.deps);
  await assert.rejects(advisorCommand('run',f,f.deps));assert.equal(f.calls,1);assert.equal(f.authCalls,1);
  writeFileSync(f.grant,JSON.stringify({id:'reset'}));await assert.rejects(advisorCommand('prepare',f,f.deps),/immutable-record-conflict/);
  const status=await advisorCommand('status',{directory:f.directory,request:'question-1'},f.deps);assert.equal(status.state,'unconfirmed');assert.ok(!JSON.stringify(status).includes('SECRET'));
});

for(const selected of ['claude-sonnet-5-5','claude-haiku-5-5','claude-fable-5-2']){
  test(`native ${selected} grant pins receipt identity/effort, replays once and cannot become another model`,async t=>{
    const f=fixture(t,false,selected);await advisorCommand('prepare',f,f.deps);
    const first=await advisorCommand('run',f,f.deps);
    assert.equal(first.state,'completed');assert.equal(first.model,selected);assert.equal(first.reportedModel,selected);
    assert.equal(first.thinking,claudeAdvisorProfile(selected).thinking);
    const replay=await advisorCommand('run',f,f.deps);assert.deepEqual(replay,first);assert.equal(f.calls,1);assert.equal(f.authCalls,1);
    assert.equal((await advisorCommand('read',{directory:f.directory,request:'question-1'},f.deps)).reportedModel,selected);
    const altered=JSON.parse(readFileSync(f.grant,'utf8'));altered.models={[model]:['xhigh']};writeFileSync(f.grant,JSON.stringify(altered));
    await assert.rejects(advisorCommand('prepare',f,f.deps),/immutable-record-conflict/);assert.equal(f.calls,1);
  });
}
test('Fable can be prepared but its owner hold blocks run before auth or counted inference',async t=>{
  const f=fixture(t,false,'claude-fable-5-1');await advisorCommand('prepare',f,f.deps);
  await assert.rejects(advisorCommand('run',f,f.deps),/advisor-model-held/);
  assert.equal(f.calls,0);assert.equal(f.authCalls,0);
});
test('one native grant cannot silently authorize multiple models, wrong effort, aliases or new long-deadline roles',()=>{
  const g={id:'pin',provider:'anthropic',transport:'claude-cli',maxConcurrent:1,models:{'claude-haiku-5-5':['medium']}};
  for(const models of [{haiku:['medium']},{'claude-haiku-5-5':['xhigh']},{'claude-sonnet-5-5':['high'],'claude-haiku-5-5':['medium']}])
    assert.throws(()=>advisorGrantPolicy({...g,models}));
  assert.throws(()=>advisorGrantPolicy({...g,deadlineProfile:'claude-advisor-long-v1'}),/invalid-advisor-deadline-profile/);
  assert.throws(()=>advisorGrantPolicy({...g,transport:undefined},{allowLegacy:true}));
});
