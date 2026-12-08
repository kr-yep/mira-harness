import test from 'node:test';import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
import {queryClaudeCliUsage} from '../src/usage/claude-cli-usage.mjs';
function fake(mode='valid'){
 const child=new EventEmitter(),requests=[];child.stdin=new PassThrough();child.stdout=new PassThrough();child.stderr=new PassThrough();
 let stopped=false;child.kill=()=>{if(!stopped){stopped=true;queueMicrotask(()=>child.emit('close',0));}return true;};
 child.stdin.on('data',chunk=>{
  const r=JSON.parse(String(chunk));requests.push(r);if(mode==='timeout')return;
  if(mode==='inference'){child.stdout.write(JSON.stringify({type:'assistant',message:'forbidden'})+'\n');return;}
  const response={type:'control_response',response:{subtype:'success',request_id:mode==='wrong-id'?'wrong':r.request_id,
    response:r.request.subtype==='get_usage'?{session:{model_usage:{}},rate_limits_available:true}: {}}};
  child.stdout.write(JSON.stringify(response)+'\n');
 });return {child,requests,get stopped(){return stopped;}};
}
test('native usage sends only initialize/get_usage and disables tools, persistence and local transcript scanning',async()=>{
 const f=fake();const value=await queryClaudeCliUsage({executable:'C:/cli/claude.exe',spawnProcess:(exe,args,options)=>{
  assert.equal(exe,'C:/cli/claude.exe');assert.equal(options.shell,false);assert.equal(options.windowsHide,true);
  for(const flag of ['--safe-mode','--restricted','--no-session-persistence','--strict-mcp-config'])assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf('--tools')+1],'');return f.child;
 }});
 assert.equal(value.rate_limits_available,true);assert.equal(f.stopped,true);
 assert.deepEqual(f.requests.map(r=>r.type),['control_request','control_request']);
 assert.deepEqual(f.requests.map(r=>r.request.subtype),['initialize','get_usage']);assert.equal(f.requests[1].request.skip_behaviors,true);
});
for(const mode of ['inference','wrong-id','timeout'])test('native quota rejects '+mode+' and closes its original process',async()=>{
 const f=fake(mode);await assert.rejects(queryClaudeCliUsage({executable:'C:/cli/claude.exe',spawnProcess:()=>f.child,timeoutMs:20}),/control-unavailable/);assert.equal(f.stopped,true);
});
test('already aborted quota request never launches a process',async()=>{
 const c=new AbortController();c.abort();await assert.rejects(queryClaudeCliUsage({executable:'C:/cli/claude.exe',signal:c.signal,spawnProcess:()=>assert.fail('must not launch')}));
});


test('quota deadline settles unavailable even when the original process never emits close',async()=>{
 const f=fake('timeout');let terminations=0;
 await assert.rejects(queryClaudeCliUsage({executable:'C:/cli/claude.exe',spawnProcess:()=>f.child,
  terminateProcess:()=>{terminations++;},timeoutMs:10}),/control-unavailable/);
 assert.equal(terminations,1);assert.equal(f.child.stdout.destroyed,true);assert.equal(f.child.stdin.destroyed,true);
});
test('quota abort settles unavailable even when termination has no close receipt',async()=>{
 const f=fake('timeout'),abort=new AbortController();let terminations=0;
 const pending=queryClaudeCliUsage({executable:'C:/cli/claude.exe',spawnProcess:()=>f.child,
  terminateProcess:()=>{terminations++;},signal:abort.signal});abort.abort();
 await assert.rejects(pending,/control-unavailable/);assert.equal(terminations,1);
});
