import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,linkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {handleLine,loadRecoveryFile,unresolvedCallRows} from '../scripts/main.mjs';
function setup(){
 const outputs=[],runs=[];
 let active,fail=false,revision=1;
 const main={status:()=>({binding:{revision},active,calls:[],workers:[],checks:[],publications:[]}),
  run:async(id,message)=>{runs.push({id,message});active={requestId:id,message,finished:!fail};if(fail)throw Error('transport-error');return {state:'answered',message:'正式結果'};},
  amend:async()=>{revision++;active=undefined;},reconcile:()=>{}};
 const s={main,output:m=>outputs.push(m),reopen:async()=>main};
 return {s,outputs,runs,fail:()=>{fail=true;},ok:()=>{fail=false;}};
}

for(const state of ['running','unconfirmed','quota-exhausted','rate-limited'])test('worker '+state+' does not globally block independent Main work',async()=>{
 const f=setup();f.s.main.status=()=>({binding:{revision:1},calls:[],workers:[{state}],publications:[],checks:[]});
 await handleLine(f.s,'Independent Main work');assert.equal(f.runs.length,1);
});
test('CLI offline: normal response is rendered; exception leaves commands usable, amend does not resend',async()=>{
 const f=setup();await handleLine(f.s,'正常工作');assert.match(f.outputs.at(-1),/answered.*正式結果/);
 f.fail();await handleLine(f.s,'失敗原文');assert.equal(f.s.lastInput,'失敗原文');assert.match(f.outputs.at(-1),/互動未結束/);
 await handleLine(f.s,'更正尚未送出');assert.equal(f.runs.length,2);assert.equal(f.s.lastInput,'更正尚未送出');
 await handleLine(f.s,'/status');assert.match(f.outputs.at(-1),/失敗原文/);
 await handleLine(f.s,'/resume');assert.equal(f.runs.length,2);
 await handleLine(f.s,'/amend');assert.equal(f.runs.length,2);
 f.ok();await handleLine(f.s,'完整更正目標');assert.equal(f.runs.length,3);assert.equal(f.runs[2].message,'完整更正目標');
 assert.equal(await handleLine(f.s,'/exit'),'exit');
});
test('CLI offline: unknown call blocks even without active input; reconciliation loads only host file',async()=>{
 const f=setup();f.s.main.status=()=>({binding:{revision:2},calls:[{state:'unconfirmed'}],workers:[],publications:[],checks:[]});
 await handleLine(f.s,'工作');assert.equal(f.runs.length,0);
 await handleLine(f.s,'/reconcile');assert.match(f.outputs.at(-1),/不接受聊天文字/);
 let selected;f.s.main.reconcile=(...args)=>{selected=args;};
 const decision={outcome:'sent-unknown',executionStopped:true,evidence:'host receipt'};
 f.s.loadRecovery=async()=>({target:'main',id:'host-selected',decision});
 await handleLine(f.s,'/reconcile');assert.deepEqual(selected,['main',decision,'host-selected']);assert.equal(f.runs.length,0);
});
test('CLI offline: command/reopen errors remain recoverable; blocked is not printed as completed',async()=>{
 const f=setup();f.s.reopen=async()=>{throw Error('reopen-failed');};
 await handleLine(f.s,'/amend');assert.match(f.outputs.at(-1),/reopen-failed/);
 f.s.reopen=async()=>f.s.main;await handleLine(f.s,'/reopen');assert.match(f.outputs.at(-1),/已重新連線/);
 f.s.main.run=async()=>({state:'blocked',message:'未正式交付'});
 await handleLine(f.s,'new');assert.ok(f.outputs.some(s=>s.includes('[blocked]：未正式交付')));
});
test('host recovery file rejects writable project files and hard links',async t=>{
 const d=mkdtempSync(join(tmpdir(),'mira-cli-recovery-'));t.after(()=>rmSync(d,{recursive:true,force:true}));
 const root=join(d,'project');mkdirSync(root);const safe=join(d,'decision.json'),unsafe=join(root,'decision.json');
 writeFileSync(safe,'{"id":"host"}');writeFileSync(unsafe,'{}');
 assert.deepEqual(await loadRecoveryFile(safe,root),{id:'host'});
 await assert.rejects(loadRecoveryFile(unsafe,root),/outside-workspace/);
 linkSync(safe,join(d,'linked.json'));await assert.rejects(loadRecoveryFile(safe,root),/unsafe/);
});
test('authoritative blockers validate every row and preserve conservative legacy fallback',()=>{
 const history=[{id:'h',state:'pending'},{id:'u',state:'unconfirmed'},{id:'d',state:'completed'}];
 assert.deepEqual(unresolvedCallRows({unresolvedCalls:[],calls:history}),[]);
 const rows=[{id:'a',state:'pending'},{id:'b',state:'unconfirmed'}];
 assert.equal(unresolvedCallRows({unresolvedCalls:rows,calls:history}),rows);
 for(const bad of [undefined,null,'x',123,{},[null],[undefined],[{}],[[]],[{state:'pending'}],[{id:1,state:'pending'}],[{id:'',state:'pending'}],[{id:' ',state:'pending'}],[{id:'a',state:'completed'}],[{id:'a',state:'pending'},{id:'a',state:'unconfirmed'}],new Array(1)]){
  assert.deepEqual(unresolvedCallRows({unresolvedCalls:bad,calls:history}),history.slice(0,2));
 }
 assert.deepEqual(unresolvedCallRows({calls:history}),history.slice(0,2));
 assert.throws(()=>unresolvedCallRows({}),/main-call-history-unavailable/);
});
test('both status commands and admission use the same validated blocker count',async()=>{
 const historical=[{id:'foreign',state:'unconfirmed'},{id:'done',state:'completed'}];
 const cases=[
  {authority:[],history:historical,count:0},
  {authority:[{id:'own',state:'unconfirmed'},{id:'shared',state:'pending'}],history:[],count:2},
  ...[undefined,null,'bad',[null],[{state:'pending'}],[{id:'dup',state:'pending'},{id:'dup',state:'pending'}]].map(authority=>({authority,history:historical,count:1}))
 ];
 for(const {authority,history,count} of cases){
  const f=setup();
  f.s.main.status=()=>({binding:{revision:1},calls:history,workers:[],publications:[],checks:[],...(authority===undefined?{}:{unresolvedCalls:authority})});
  for(const command of ['/status','/resume']){
   f.outputs.length=0;await handleLine(f.s,command);
   assert.match(f.outputs[0],new RegExp('待核對 Main 請求：'+count+'(?:\\n|$)'));
   assert.equal(f.runs.length,0);
  }
  await handleLine(f.s,'independent input');assert.equal(f.runs.length,count?0:1);
  assert.equal(history.some(row=>row.id==='foreign'),historical===history);
 }
});
