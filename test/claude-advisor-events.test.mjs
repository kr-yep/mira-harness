import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,appendFileSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {advisorEventJournal,readAdvisorEvents,finalClaudeStreamResult} from '../scripts/claude-advisor-events.mjs';
import {executeClaudeAdvisorNative,claudeAdvisorConnection,claudeAdvisorArguments} from '../scripts/claude-advisor-transport.mjs';
import {advisorCommand} from '../scripts/advisor.mjs';

const model='claude-opus-5-5';
const result=()=>({type:'result',subtype:'success',is_error:false,result:'advice',num_turns:1,
  session_id:'00000000-0000-4000-8000-000000000001',modelUsage:{[model]:{}},
  usage:{input_tokens:2,output_tokens:3,cache_read_input_tokens:0,cache_creation_input_tokens:0}});
const auth={exitCode:0,stdout:JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',email:'AUTH_SECRET'}),stderr:'AUTH_SECRET'};
function temp(t){const root=mkdtempSync(join(tmpdir(),'advisor-events-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;}

test('inference output arrives before close; UTF-8 split bytes and unterminated stderr survive; heartbeat does not cancel',{timeout:6000},async()=>{
  const events=[];let resolved=false,ready;const outputReady=new Promise(r=>ready=r);
  const script=`const b=Buffer.from('中');process.stdout.write(b.subarray(0,1));setTimeout(()=>{process.stdout.write(b.subarray(1));process.stderr.write('warning without newline');},50);setTimeout(()=>{},300);`;
  const pending=executeClaudeAdvisorNative(process.execPath,['-e',script],{timeoutMs:3000,heartbeatMs:25,onEvent:e=>{events.push(e);if(e.type==='output'&&e.stream==='stderr')ready();}}).then(value=>{resolved=true;return value;});
  await outputReady;assert.equal(resolved,false);
  assert.ok(events.some(e=>e.type==='output'&&e.stream==='stderr'));
  assert.ok(!events.some(e=>e.type==='process-end'));
  const done=await pending;assert.equal(resolved,true);
  assert.equal(done.stdout,'中');assert.equal(done.stderr,'warning without newline');
  assert.equal(events.filter(e=>e.type==='output'&&e.stream==='stdout').map(e=>e.text).join(''),'中');
  assert.ok(events.some(e=>e.type==='heartbeat'));
  assert.equal(events.at(-1).type,'process-end');assert.equal(done.nativeExecution.stopRequestedAt,null);
});

test('journal survives reopen, cursor batches avoid duplicates, partial tail retries and reads never dispatch',async t=>{
  const directory=temp(t),notify=[];const append=advisorEventJournal(directory,'one',e=>notify.push(e));
  for(let i=0;i<70;i++)append({type:'output',stream:'stderr',text:'event '+i});
  const deps={connection:()=>{throw Error('must not authenticate or dispatch');}};
  const first=await advisorCommand('events',{directory,request:'one'},deps);
  assert.equal(first.events.length,64);assert.equal(first.nextCursor,64);assert.equal(first.hasMore,true);
  const next=await advisorCommand('events',{directory,request:'one',after:first.nextCursor},deps);
  assert.equal(next.events.length,6);assert.equal(next.nextCursor,70);assert.equal(next.hasMore,false);
  assert.deepEqual([...first.events,...next.events],notify);
  appendFileSync(next.path,'{"type":"output"');
  const tail=readAdvisorEvents(directory,'one',70);assert.equal(tail.incompleteTail,true);assert.equal(tail.nextCursor,70);
  assert.throws(()=>readAdvisorEvents(directory,'../one'),/cursor/);
  assert.throws(()=>readAdvisorEvents(directory,'one',-1),/cursor/);
});

test('stream final result validates only once at end; malformed/missing/duplicate/trailing records cannot succeed',()=>{
  const end=JSON.stringify(result());
  assert.equal(finalClaudeStreamResult('{"type":"system"}\n'+end+'\n'),end);
  for(const text of ['',end+'\n'+end,end+'\n{"type":"assistant"}','bad\n'+end,'{"type":"system"}',end+'\n{bad'])
    assert.equal(finalClaudeStreamResult(text),null);
});

test('events on a missing store do not create files, authenticate or start a request',async t=>{
  const directory=join(temp(t),'missing-store');
  const r=await advisorCommand('events',{directory,request:'none'},{connection:()=>{throw Error('must not invoke');}});
  assert.equal(r.missing,true);assert.equal(existsSync(directory),false);
});

test('stream options keep exact model/safety guards; auth stays private and refusal remains unconfirmed',async()=>{
  const args=claudeAdvisorArguments(model,'xhigh',{stream:true});
  assert.equal(args[args.indexOf('--output-format')+1],'stream-json');
  assert.ok(args.includes('--verbose')&&args.includes('--include-partial-messages'));
  assert.ok(args.includes('--safe-mode')&&args.includes('--restricted'));
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]),{switchModelsOnFlag:false,availableModels:[model],fallbackModel:[]});
  const events=[];let sends=0;
  const c=claudeAdvisorConnection(process.execPath,{onEvent:e=>events.push(e),execute:async(args,options)=>{
    if(args[0]==='auth'){assert.equal(options.onEvent,undefined);return auth;}
    sends++;options.onEvent({type:'output',stream:'stderr',text:'provider warning'});
    const raw=result();raw.is_error=true;raw.safety_stops=1;
    return {exitCode:1,stdout:'{"type":"system"}\n'+JSON.stringify(raw)+'\n',stderr:'provider warning'};
  }});
  const r=await c.run({model,thinking:'xhigh',prompt:'INPUT_SECRET',timeoutMs:3000});
  assert.equal(sends,1);assert.equal(r.state,'unconfirmed');assert.ok(r.validationIssues.includes('safety_stop'));
  assert.equal(events.at(-1).type,'validation');assert.equal(events.at(-1).safetyStops,1);
  assert.ok(!JSON.stringify(events).includes('AUTH_SECRET'));assert.ok(!JSON.stringify(events).includes('INPUT_SECRET'));
  assert.match(r.stdout,/"type":"system"/);
});

test('observer failure cannot abort inference; timeout emits stop cause and preserves partial messages',async()=>{
  const success=await executeClaudeAdvisorNative(process.execPath,['-e',"process.stdout.write('done')"],{timeoutMs:3000,onEvent:()=>{throw Error('broken sink');}});
  assert.equal(success.exitCode,0);assert.equal(success.nativeExecution.cause,'process-exit');
  assert.ok(success.nativeExecution.observationErrors>0);
  const events=[];
  const stopped=await executeClaudeAdvisorNative(process.execPath,['-e',"process.stdout.write('partial');setTimeout(()=>{},10000)"],{timeoutMs:400,onEvent:e=>events.push(e)});
  assert.equal(stopped.nativeExecution.cause,'caller-timeout');
  assert.ok(events.some(e=>e.type==='output'&&e.text==='partial'));
  assert.ok(events.some(e=>e.type==='stop-requested'&&e.cause==='caller-timeout'));
  assert.equal(events.at(-1).type,'process-end');
});

test('actual bridge streams child output into durable events before result; replay and cursor read never resend',{timeout:6000},async t=>{
  const root=temp(t),directory=join(root,'store'),packet=join(root,'packet.json'),grant=join(root,'grant.json');
  writeFileSync(packet,JSON.stringify({requestId:'live-fixture',question:'fixture',reason:'offline',task:'check events',acceptance:['no model call'],sources:[]}));
  writeFileSync(grant,JSON.stringify({id:'offline-events',provider:'anthropic',transport:'claude-cli',
    models:{[model]:['xhigh']},expiresAt:Date.now()+60000,maxCalls:1,maxConcurrent:1,timeoutMs:3000}));
  const notifications=[];let sends=0,ready;const outputReady=new Promise(r=>ready=r);
  const deps={onEvent:e=>{notifications.push(e);if(e.type==='output'&&e.text==='fixture warning')ready();},connection:(_cli,options)=>claudeAdvisorConnection(process.execPath,{...options,execute:async(args,request)=>{
    if(args[0]==='auth')return auth;
    sends++;
    const script=`process.stdout.write('{"type":"system"}\\n');process.stderr.write('fixture warning');setTimeout(()=>process.stdout.write(${JSON.stringify(JSON.stringify(result())+'\n')}),350);`;
    return executeClaudeAdvisorNative(process.execPath,['-e',script],request);
  }})};
  const options={directory,packet,grant};await advisorCommand('prepare',options,deps);
  const pending=advisorCommand('run',options,deps);
  await outputReady;
  assert.ok(notifications.some(e=>e.type==='output'&&e.text==='fixture warning'));
  const before=readAdvisorEvents(directory,'live-fixture');assert.ok(before.events.length>0);
  const done=await pending;assert.equal(done.state,'completed');assert.equal(sends,1);
  const bytes=readFileSync(done.eventLog,'utf8');
  assert.equal(notifications.at(-1).type,'validation');
  assert.ok(!bytes.includes('AUTH_SECRET'));
  const replay=await advisorCommand('run',options,deps);assert.deepEqual(replay,done);
  assert.equal(readFileSync(done.eventLog,'utf8'),bytes);assert.equal(sends,1);
});
