import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {edgeWindows,policyFor,priorCosts,retirePolicy} from '../src/runtime/delegation/edge-learning.ts';
import {runEdge} from '../src/runtime/delegation/edge-bridge.mjs';
import {prepareFlow,recordFlow,renderEvidence} from '../src/runtime/delegation/edge-flow.ts';
import {mainInstructions} from '../src/runtime/main/main-tool-protocol.ts';
const enabled={skip:!existsSync(join('target/release',process.platform==='win32'?'mira-edge.exe':'mira-edge'))};
function directory(t){
  const d=mkdtempSync(join(tmpdir(),'mira-policy-'));
  t.after(()=>rmSync(d,{recursive:true,force:true}));
  return d;
}

test('dynamic Edge has no fixed Git chain even with machine tools',()=>{
  const names=['run_command','start_agent','read_resources'];
  const edge=mainInstructions(names,{cloudDelegation:true,edge:true});
  assert.doesNotMatch(edge,/Claude|Gemini|PLAN\.md|never by price/);
  assert.match(edge,/inspect git diff/);
  assert.match(mainInstructions(names,{cloudDelegation:true}),/PLAN\.md/);
});
test('record local Main separately and settle the actual author receipt',t=>{
  const d=directory(t),journal={put(){}};
  const f={before:new Set(),plan:{route:'full'},profile:'local-openai/local-main/none',remote:[],start:performance.now()-1000,timings:{gpuLoad:400},
    tools:new Set(),nodes:[{id:'a',kind:'author',state:'running',ms:5}]};
  const row=(id,route,n)=>({id,route,wallMs:67,state:'completed',metrics:[{role:'total',delta:n},{role:'cacheRead',delta:0}]});
  recordFlow(d,journal,'k',f,{requests:[row('l','main',500),row('a','claude-agent',80)]},'answered');
  const receipt=JSON.parse(readFileSync(join(d,'edge-workflows.jsonl'),'utf8'));
  assert.equal(receipt.fresh,80);assert.equal(receipt.tokens,80);
  assert.equal(receipt.loadMs,400);assert.equal(receipt.activeMs,receipt.wallMs-400);
  assert.equal(receipt.nodes[0].state,'completed');assert.equal(receipt.nodes[0].ms,67);
});
test('tightest reset pace is independent of hard remaining capacity and stale status',()=>{
  const w=(usedPercent,h)=>({usedPercent,resetsAt:new Date(h*3600000).toISOString()});
  const main={state:'observed',windows:[w(78,1),w(30,100)]};
  const rates=edgeWindows({routes:{openai:main,agy:{...main,stale:true},claude:{state:'observed',windows:[w(40,0)]}},readAt:0},80);
  assert.equal(rates.openai.pointsPerHour,0.5);
  assert.equal(rates.openai.resetMs,360000000);
  assert.equal(rates.agy,undefined);
  assert.equal(rates.claude.resetMs,undefined);
  assert.deepEqual(edgeWindows({clockRegressed:true},80),{});
});
test('only the active Dream candidate retires, fixed arms never read it',t=>{
  const d=directory(t);
  writeFileSync(join(d,'edge-workflow-policy.json'),JSON.stringify({version:1,winner:'focused'}));
  assert.equal(policyFor(d,'rust',false),'serial');
  assert.equal(policyFor(d,'rsi',false),'parallel');
  assert.equal(policyFor(d,'dream',false),'focused');
  retirePolicy(d,'blocks',20);
  retirePolicy(d,'focused',100);
  assert.equal(policyFor(d,'dream',false),'focused');
  retirePolicy(d,'focused',70);
  assert.equal(policyFor(d,'dream',false),'parallel');
});
test('separate engine, thermal and size buckets for cross-profile node observations',t=>{
  const d=directory(t);
  const sample={kind:'local',state:'done',model:'plain',warm:true,bytes:10000,ms:123,profile:'other'};
  writeFileSync(join(d,'edge-nodes.jsonl'),[sample,{...sample,model:'mtp'},{...sample,warm:false},
    {...sample,bytes:500},{...sample,state:'partial'}].map(o=>JSON.stringify(o)).join('\n'));
  assert.deepEqual(priorCosts(d,11000,true,'plain').local,{ms:123,n:1});
});
test('approved context applies only to expanded and default Dream, with focused fallback',t=>{
  const d=directory(t);
  writeFileSync(join(d,'edge-workflow-policy.json'),JSON.stringify({version:1,winner:'focused'}));
  writeFileSync(join(d,'edge-context-policy.json'),JSON.stringify({version:1,winner:'numbered'}));
  assert.equal(policyFor(d,'adaptive',false),'focused');
  assert.equal(policyFor(d,'expanded',false),'numbered');
  assert.equal(policyFor(d,'dream',false),'numbered');
  retirePolicy(d,'numbered',70);
  assert.equal(policyFor(d,'expanded',false),'focused');
});
test('numbered evidence retains paths, partial markers, whole-file facts and verbatim numbered rows',()=>{
  const packet=[
    {path:'inbox/a.csv',partial:true,wholeFile:{rows:123},blocksFromLine:[[1,['one','']],[5,['column\t\"quote\"']]]},
    {path:'inbox/b.json',partial:false,wholeArrays:{values:[1,2]}},
  ];
  const content=renderEvidence(packet,true);
  const [a,first,second,fifth,b]=content.split('\n').slice(1);
  assert.deepEqual(JSON.parse(a),{path:'inbox/a.csv',partial:true,wholeFile:{rows:123}});
  assert.deepEqual([first,second,fifth],['1\tone','2\t','5\tcolumn\t\"quote\"']);
  assert.deepEqual(JSON.parse(b),{path:'inbox/b.json',partial:false,wholeArrays:{values:[1,2]}});
});
test('profile transfer needs warm GPU and pressure, never transfers a paid admission',enabled,async()=>{
  const gpu={ready:true,freeVramMiB:7500,freeRamMiB:18000,gpuBusyPercent:5};
  const shared=['b','c'].flatMap(caseId=>['rust','local','paid'].map(route=>({caseId,route,
    class:'semantic',quality:100,bytes:1200,wallMs:500,warm:true,fresh:route==='rust'?1000:300})));
  const input={message:'摘要',sources:[{path:'a.txt',content:'a'.repeat(1200)}],shared,gpu,paid:true,headroom:60};
  const plan=more=>runEdge({...input,...more},undefined,'flow');
  assert.equal((await plan({})).route,'rust');
  const lean=await plan({pace:0.3});
  assert.equal(lean.route,'local');
  assert.equal(lean.estimates.candidates.local.transferred,true);
  assert.equal(lean.estimates.forecast,null);
  assert.equal((await plan({headroom:5,gpu:{...gpu,ready:false}})).route,'rust');
  shared[1].quality=55;
  assert.equal((await plan({headroom:2})).route,'rust');
});
test('source workers join in order, record no source text, and concurrent cloud waits use interval union',enabled,async t=>{
  const d=directory(t), saved=new Map();
  const journal={get:k=>saved.get(k),fixed:(k,v)=>saved.set(k,v),put:(k,v)=>saved.set(k,v)};
  const f=await prepareFlow({directory:d,profile:'p',key:'k',requestId:'r',journal,message:'查 inbox/a.txt 和 inbox/b.txt',
    usage:()=>({requests:[]}),read:path=>({path,hash:path,content:'unrelated private source'}),filter:s=>s,assertCurrent(){}});
  assert.deepEqual(f.nodes.at(-1).deps,['source-0','source-1']);
  const r={route:'main',metrics:[{role:'total',delta:10},{role:'cacheRead',delta:2}]};
  recordFlow(d,journal,'k',f,{requests:[{...r,id:1,startedAt:100,finishedAt:130},{...r,id:2,startedAt:120,finishedAt:160}]},'answered');
  const last=journal.get('edge-last:k');
  assert.equal(last.timings.cloudBusy,60);
  assert.equal(last.fresh,16);
  assert.doesNotMatch(JSON.stringify(last),/private source|a\.txt/);
});
