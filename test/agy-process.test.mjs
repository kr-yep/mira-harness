import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runAgyTurn } from '../src/runtime/delegation/agy-process.ts';
const fixture=fileURLToPath(new URL('./fixtures/agy-child.mjs',import.meta.url));
const rejectionFixture=fileURLToPath(new URL('./fixtures/agy-persistent-child.mjs',import.meta.url));
const input={executable:process.execPath,cwd:process.cwd(),model:'claude-sonnet-5-5-high',
  prompt:'繁中 ` $(echo danger) \\ " __proto__',timeoutMs:3000};
const transport=mode=>(file,args,options)=>{
 assert.equal(file,process.execPath);assert.equal(options.shell,false);assert.equal(options.windowsHide,true);
 assert.ok(!args.includes('-p')&&!args.includes('--continue')&&!args.includes('--dangerously-skip-permissions'));
 assert.equal(args[args.indexOf('--model')+1],input.model);
 return spawn(file,[fixture,...args],{...options,env:{...process.env,MIRA_FIXTURE_MODE:mode}});
};
test('real child stdin preserves text and split UTF8; nested result envelope is parsed',async()=>{
 const r=await runAgyTurn(input,transport('split'));
 assert.equal(r.state,'completed');assert.equal(r.response,input.prompt);assert.equal(r.usage.total_tokens,5);
});
for(const mode of ['result','stderr','turns','tokens','activity','quota','resource-exhausted','timeout-status'])test('model rejection at process exit: '+mode,async()=>{
 const r=await runAgyTurn({...input,model:'gemini-3.8-flash-medium'},(file,args,options)=>
  spawn(file,[rejectionFixture,`--reject-model=${mode}`,...args],options));
 if(mode==='result'||mode==='stderr'){
  assert.equal(r.state,'not-started');assert.equal(r.reason,'invalid-model-selection');assert.equal(r.exitCode,1);
 }else{
  assert.equal(r.state,'unconfirmed');
  assert.equal(r.reason,({'quota':'quota-exhausted','timeout-status':'cli-diagnostic-failure'})[mode]??'incomplete-result');
 }
});
for(const mode of ['empty','usage','wrong-conversation','wrong-model','denied','quota','timeout','malformed','duplicate','exit','overflow']){
 test('rejects incomplete or contradictory CLI output: '+mode,async()=>{
  const r=await runAgyTurn(input,transport(mode));assert.equal(r.state,'unconfirmed');
  if(mode==='quota')assert.equal(r.reason,'quota-exhausted');
 });
}
test('explicit continuation must return the same conversation',async()=>{
 const r=await runAgyTurn({...input,conversationId:'21234567-89ab-cdef-0123-456789abcdef'},transport('ok'));
 assert.equal(r.reason,'conversation-mismatch');
});
test('abort before launch and during execution are distinct',async()=>{
 const aborted=new AbortController();aborted.abort();
 const r=await runAgyTurn({...input,signal:aborted.signal},()=>{throw Error('must not spawn');});
 assert.equal(r.state,'not-started');
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),150);
 try{const live=await runAgyTurn({...input,signal:controller.signal},transport('hang'));
 assert.equal(live.state,'unconfirmed');assert.equal(live.reason,'aborted');}
 finally{clearTimeout(timer);}
});
test('missing executable reports not-started',async()=>{
 const r=await runAgyTurn({...input,executable:process.execPath+'.missing'});
 assert.equal(r.state,'not-started');
});
test('deadline stops an unresponsive child with a bounded outcome',async()=>{
 const r=await runAgyTurn({...input,timeoutMs:100},transport('hang'));
 assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'timeout');assert.ok(r.wallMs<8000);
});
