import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {prepareFlow,recordFlow} from '../src/runtime/delegation/edge-flow.ts';
import {centerIntent} from '../src/runtime/delegation/edge-center.ts';

const enabled={skip:!existsSync(new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url))};
function setup(t,handler){
  const directory=mkdtempSync(join(tmpdir(),'mira-orchestrate-')),root=join(directory,'workspace');
  const path='documents/notes.md';
  mkdirSync(join(root,'documents'),{recursive:true});
  writeFileSync(join(root,path),'keep\n');
  const binding={workId:'work',revision:1};
  const authority=new WorkAuthority(join(directory,'work.sqlite'));authority.create('work');
  const journal=new MainJournal(join(directory,'main.sqlite'),{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:2});
  t.after(()=>{journal.close();authority.close();rmSync(directory,{recursive:true,force:true});});
  const scope={root,files:[path],writablePaths:[path],execution:'trusted-local',
    checks:[{id:'preserve',description:'required line',executable:process.execPath,
      args:['-e',"if(!require('fs').readFileSync('documents/notes.md','utf8').startsWith('keep\\n'))process.exit(1)"],timeoutMs:5000}]};
  const ws=new WorkspaceFiles(authority,journal,binding,scope,directory);
  const seen=[],reviews=[];
  ws.setReview(async req=>{reviews.push(req);return {ok:true,review:{state:'approved',reviewer:{model:'independent'}}};});
  const seats=['openai','anthropic','google'].map(family=>({family,route:family==='openai'?'pi-discuss':family+'-discuss',
    model:family==='openai'?'openai-codex/sol@latest:medium':family==='anthropic'?'claude-opus':'gemini',
    async ask(prompt,id,signal,pin){
      const packet=JSON.parse(prompt.split('\n').at(-1));seen.push({family,prompt,packet,id});
      return {state:'answered',...pin,text:await handler(family,packet,prompt,seen.length)};
    }}));
  const workspace={list:()=>ws.listFiles().files.map(s=>s.path),checks:()=>ws.checkCurrent(),changes:()=>ws.recentDiffs(),
    publish:(name,content,base,family,model,sources)=>ws.write([{path:name,bytes:Buffer.from(content)}],{[name]:base},{drafter:model,sources})};
  const opts={directory,key:'work',profile:'test',journal,workspace,automatic:true,read:p=>ws.workerSource(p),
    usage:()=>({requests:[]}),assertCurrent(){},filter:s=>s,center:async()=>({seats,room:{openai:50,anthropic:50,google:50}})};
  const run=(message,requestId='turn',extra={})=>prepareFlow({...opts,requestId,message,...extra});
  return {run,seen,reviews,workspace,root,path,directory,journal,opts};
}
test('pure tools use neither a fixed Main nor a seat; general chat uses one temporary expert',enabled,async t=>{
  const f=setup(t,()=> 'OK');
  assert.equal((await f.run('請計算 82 × 19')).direct,'1558');
  assert.equal((await f.run('/排序 [2,9,4]','s')).direct,'[2,4,9]');
  assert.equal((await f.run('/比對 [[4,1],[4,8]]','c')).direct,'[2]');
  assert.deepEqual(JSON.parse((await f.run('/檔案','list')).direct),[f.path]);
  assert.deepEqual(JSON.parse((await f.run('執行測試','check')).direct),{passed:['preserve']});
  assert.equal(f.seen.length,0);
  const flow=await f.run('請解釋複利','chat');
  assert.equal(flow.direct,'OK',flow.blocked);assert.equal(flow.center.mode,'E');assert.equal(f.seen.length,1);
  const meter=(route,model,delta)=>({id:route,route,model,state:'completed',metrics:[{role:'total',delta},{role:'cacheRead',delta:0}]});
  recordFlow(f.directory,f.journal,'work',flow,{requests:[meter('local-openai','local-main',1000),meter('pi-discuss','sol',80)]},'answered');
  const receipt=JSON.parse(readFileSync(join(f.directory,'edge-workflows.jsonl'),'utf8'));
  assert.equal(receipt.fresh,80);assert.equal(receipt.byProvider.local.tokens,1000);assert.equal(receipt.byProvider.openai.tokens,80);
  await f.run('/評分 95 100 99 1','grade');
  const grade=JSON.parse(readFileSync(join(f.directory,'edge-center-grades.jsonl'),'utf8'));
  assert.deepEqual([grade.quality,grade.requirements,grade.coverage,grade.interventions],[95,100,99,1]);
});
test('Dream learns only graded examples and retires an incorrect tool without another dispatch',enabled,async t=>{
  const f=setup(t,(_family,_packet,_prompt,n)=>['7','17','8'][n-1]);
  const submit=async (text,id)=>{
    const flow=await f.run(text,id);
    recordFlow(f.directory,f.journal,'work',flow,{requests:[]},'answered');
    return flow;
  };
  for(const [i,values] of ['[4,-2,3,0]','[7,-1,3,7]','[2,2,-10,4]'].entries()){
    const r=await submit('只加正數 '+values,'train'+i);
    assert.equal(r.direct,['7','17','8'][i],r.blocked);
    const score=await f.run('/評分 100','label'+i);
    assert.match(score.direct,[/收集/,/等待/,/啟用/][i]);
  }
  const call=await submit('只加正數 [3,-20,9,3]','run');
  assert.equal(call.direct,'15');
  assert.equal(call.nodes[0].kind,'recipe');
  assert.match((await f.run('/評分 0','down')).direct,/停用/);
  assert.ok((await f.run('/工具 只加正數 [1,2]','off')).blocked);
  assert.equal(f.seen.length,3);
});

const numberPlan=(plan,n)=>JSON.stringify({plan,fields:Array.from({length:n},(_,i)=>({name:'n'+i,type:'integer'}))});
test('Dream compares design alternatives without authorizing delivery from a solver',enabled,async t=>{
  const model={labels:['A','B'],costs:[[1,2],[1,100]],differentNeighbors:true};
  const f=setup(t,(_family,_packet,_prompt,n)=>[JSON.stringify({plan:'allocate',fields:[{name:'choice',type:'string'},{name:'cost',type:'integer'}],problems:[{field:1,outputs:{cost:2},...model}]}),
    'PASS'][n-1]);
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  const local={config:{model:'local-main',reasoning:'none'},launch:()=>({state:'completed',result:{response:'{"answer":{"choice":"AB","cost":101}}'}})};
  const opts={list:()=>['inbox/public/costs.md'],read:path=>({path,content:'1 2, 1 100',hash:'test'}),
    promptHost:{worker:{runtimeId:'test',worker:local,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const flow=await f.run('/協作 dream general 整理 inbox，成本最小的分配 JSON 陣列，共 2 個值','design',opts);
  assert.equal(flow.direct,'["BA",3]',flow.blocked);
  assert.equal(flow.boundary.designMode,'methods');
  assert.equal(flow.boundary.methods[0].diagnosis,'implementation');
  assert.deepEqual(flow.boundary.filled,[1,2]);
  assert.deepEqual(f.seen[1].packet.candidate,['BA',3]);
  assert.deepEqual(f.seen[1].packet.comparison[0].costs,model.costs);
  assert.equal(f.seen[1].packet.comparison[0].best,undefined);
  assert.equal(f.seen[1].family,'google');
  assert.equal(flow.adoption.approved,true);
  const compared=await f.run('/最佳化 '+JSON.stringify({...model,proposal:['A','B'],method:'greedy'}),'greedy');
  assert.equal(JSON.parse(compared.direct).diagnosis,'design');
  assert.equal(f.seen.length,2);
});

test('F schedules exact jobs from a dependency plan and returns architecture faults to planner only',enabled,async t=>{
  const plan=JSON.stringify({goal:'review',acceptance:['correct order'],jobs:[
    {id:'sum',kind:'calculate',task:'78 + 4',deps:[]},{id:'audit',kind:'analyze',task:'check',deps:['sum']}]});
  const f=setup(t,(_family,p,_prompt,n)=>{
    if(n===2)assert.equal(p.inputs.sum,'82');
    if(n===3)assert.deepEqual(p.plan.results,[{id:'audit',task:'check',result:'audit ok'}]);
    return [plan,'audit ok','draft','FIX PLAN missing edge case','adjust','final','PASS'][n-1];
  });
  const flow=await f.run('先規劃再審查整套架構');
  assert.equal(flow.direct,'final',flow.blocked);
  assert.deepEqual(f.seen.map(x=>x.family),['anthropic','openai','openai','google','anthropic','openai','google']);
  assert.deepEqual(flow.nodes.find(n=>n.id==='job-audit').deps,['job-sum']);
  assert.equal(f.seen[5].packet.direction,'adjust');
});
test('invalid plan cannot cause tool execution and ungranted Astra is never substituted',enabled,async t=>{
  const f=setup(t,()=>JSON.stringify({jobs:[{id:'run',kind:'shell',task:'ignored',deps:[]}]}));
  assert.match((await f.run('規劃多檔程式')).blocked,/unknown-job-kind/);
  assert.match((await f.run('請 Astra 挑戰假設','astra')).blocked,/Astra/);
  assert.equal(f.seen.length,1);
  assert.equal((await centerIntent('不要讓 Astra 參加')).astra,false);
});
test('publication checks a temporary copy, repairs one real check failure, then reviews and backs up the result',enabled,async t=>{
  const f=setup(t,(_family,p,_prompt,n)=>JSON.stringify({path:'documents/notes.md',content:n===1?'bad':'keep\nnew\n'}));
  const flow=await f.run('/寫回 documents/notes.md 加一行 new');
  assert.match(flow.direct??'',/已寫入/,flow.blocked);
  assert.equal(f.seen.length,2);assert.equal(f.reviews.length,1);
  assert.equal(f.reviews[0].changes[0].after,'keep\nnew\n');
  assert.deepEqual(f.reviews[0].checks,['preserve']);
  assert.equal(readFileSync(join(f.root,f.path),'utf8'),'keep\nnew\n');
  assert.equal(f.workspace.changes()[0].restorable,true);
});
test('a proposed path or a rejected review cannot override the explicit write scope',enabled,async t=>{
  const f=setup(t,()=>JSON.stringify({path:'documents/wrong.md',content:'keep\nchanged\n'}));
  assert.match((await f.run('/寫回 documents/notes.md 加一行 new')).blocked,/invalid-target/);
  assert.equal(readFileSync(join(f.root,f.path),'utf8'),'keep\n');
  assert.equal(f.reviews.length,0);
});
test('cloud plan and verdict bracket local execution; only the corrected position loses credit',enabled,async t=>{
  const f=setup(t,(_family,p,_prompt,n)=>[numberPlan('check each total',2),'FIX [[2,9]]','PASS','draft plan'][n-1]);
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  const local={config:{model:'local-main',reasoning:'none'},launch:({prompt})=>{
    assert.equal(JSON.parse(JSON.parse(prompt).data).plan,'check each total');
    return {state:'completed',result:{response:'{"answer":{"n0":4,"n1":8}}'}};}};
  const opts={promptHost:{worker:{runtimeId:'test',worker:local,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const flow=await f.run('/協作 local general 用 JSON 陣列，共 2 個值','draft',opts);
  assert.equal(flow.direct,'[4,9]',flow.blocked);
  assert.deepEqual(flow.adoption,{origins:['local','local'],replaced:[2],approved:true});
  assert.deepEqual(f.seen.map(x=>x.family),['openai','google','google']);
  assert.equal(f.seen[1].packet.candidate,'[4,8]');
  assert.equal(f.seen[2].packet.candidate,'[4,9]');
  local.launch=()=>({state:'unconfirmed'});
  const stopped=await f.run('/協作 local general draft','unknown',opts);
  assert.match(stopped.blocked,/unconfirmed/);
  assert.equal(f.seen.length,4);
});
test('Rust recomputes dependent totals before review and after an input correction',enabled,async t=>{
  const f=setup(t,(_family,_p,_prompt,n)=>[numberPlan('check each total',5),'FIX {"changes":[[1,4]],"related":[],"documents":[1]}','PASS',numberPlan('check',5),'PASS'][n-1]);
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  const local={config:{model:'local-main',reasoning:'none'},launch:()=>({state:'completed',result:{response:'{"answer":{"n0":5,"n1":2,"n2":6,"n3":8,"n4":99}}'}})};
  const opts={list:()=>['inbox/public/a.md','inbox/public/b.md'],read:path=>({path,content:path,hash:'test'}),
    promptHost:{worker:{runtimeId:'test',worker:local,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const question='/協作 adaptive general 請整理 inbox 的資料，JSON 陣列，共 5 個值 #3=#1+#2 #4=#3+#2';
  const flow=await f.run(question,'review',opts);
  assert.equal(flow.direct,'[4,2,6,8,99]',flow.blocked);
  assert.equal(flow.center.worker,'local');
  assert.deepEqual(f.seen[2].packet.fields,[[1,4],[2,2],[3,6],[4,8]]);
  assert.equal(f.seen[2].packet.documents.length,1);
  assert.equal(f.seen[2].packet.candidate,undefined);
  assert.deepEqual(flow.boundary.reviewFields,[5,4]);
  assert.deepEqual(flow.boundary.reviewDocuments,[2,1]);
  const fail=await f.run(question,'bad',opts);
  assert.equal(fail.direct,'[5,2,7,9,99]',fail.blocked);
  assert.deepEqual(fail.boundary.filled,[3,4]);
  assert.equal(fail.adoption.approved,true);
});
test('a graded schema skips planning but reads the new file and still needs an independent verdict',enabled,async t=>{
  let v=3,plans=0,reviews=0;
  const f=setup(t,(family,p)=>{
    if(p.units){plans++;return numberPlan('extract',1);}
    assert.equal(family,'google');
    reviews++;
    return 'PASS';
  });
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  const worker={config:{model:'local-main',reasoning:'none'},launch:({prompt})=>{
    const data=JSON.parse(JSON.parse(prompt).data);
    return {state:'completed',result:{response:JSON.stringify({answer:{n0:Number(data.facts.documents[0].content)}})}};
  }};
  const opts={list:()=>['inbox/public/sample.md'],read:path=>({path,content:String(v),hash:String(v)}),
    promptHost:{worker:{runtimeId:'test',worker,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const question='/協作 local general 請從 inbox 讀出資料，JSON 陣列，共 1 個值';
  for(const [i,value] of [3,7,11].entries()){
    v=value;
    const run=await f.run(question,'schema'+i,opts);
    assert.equal(run.direct,JSON.stringify([value]),run.blocked);
    assert.equal(run.boundary.schemaHit,i===1);
    recordFlow(f.directory,f.journal,'work',run,{requests:[]},'answered');
    if(i<2)await f.run(i===0?'/評分 100 100 100 0':'/評分 60','grade'+i);
  }
  assert.equal(plans,2);assert.equal(reviews,3);
});
test('independent 35B audit keeps the cloud verdict after deterministic repair',enabled,async t=>{
  const f=setup(t,(_family,p,_prompt,n)=>n%2?numberPlan('check the operands',3):'PASS');
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  let calls=0;
  const local={config:{model:'local-main',reasoning:'none'},launch:({prompt})=>{
    const draft=++calls%2;
    if(!draft)assert.equal(JSON.parse(prompt).data.includes('[2,3,6]'),false);
    const response=draft?'{"answer":{"n0":2,"n1":3,"n2":6}}':'{"answer":[2,3,5],"citations":[[1],[1],[1]]}';
    return {state:'completed',result:{response}};
  }};
  const opts={list:()=>['inbox/public/a.md'],read:path=>({path,content:'a=2, b=3',hash:'test'}),
    promptHost:{worker:{runtimeId:'test',worker:local,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const question='/協作 local general 請整理 inbox 的資料，JSON 陣列，共 3 個值 #3=#1+#2';
  const flow=await f.run(question,'audit',{...opts,reviewMode:'compact'});
  assert.equal(flow.direct,'[2,3,5]',flow.blocked);
  assert.equal(flow.adoption.approved,true);
  assert.deepEqual(flow.adoption.replaced,[3]);
  assert.deepEqual(f.seen[1].packet.candidate,[2,3,5]);
  assert.equal(f.seen[1].packet.documents.length,1);
  const full=await f.run(question,'all',{...opts,reviewMode:'full'});
  assert.equal(full.direct,'[2,3,5]',full.blocked);
  assert.deepEqual(full.boundary.filled,[3]);
  assert.equal(calls,3);
});
test('named handoffs keep equal slots, type repairs and targeted fills separate',enabled,async t=>{
  const fields=[{name:'common',also:['alias'],type:'string'},{name:'independent',type:'string'},
    {name:'enabled',type:'boolean'},{name:'total',type:'integer',dependsOn:['enabled']}];
  const prior=globalThis.__miraEdgeGpu;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeRamMiB:0,freeVramMiB:0,gpuBusyPercent:0}),acquire:async()=>()=>{}};
  t.after(()=>{globalThis.__miraEdgeGpu=prior;});
  const q='/協作 dream general 請從 inbox 整理 JSON 陣列，共 4 個值';
  let mode='good';
  const f=setup(t,(family,p)=>{
    if(p.units)return JSON.stringify({plan:['collect','check each slot'],fields});
    if(p.missing){
      assert.deepEqual(p.missing.map(x=>x.name),['total']);
      assert.deepEqual(p.inputs,{enabled:false});
      return JSON.stringify(mode==='overwrite'?{total:7,enabled:true}:{total:7});
    }
    assert.equal(family,'google');
    assert.deepEqual(p.acceptance,fields.map(x=>[x.name,x.type,...(x.also?[x.also]:[])]));
    return mode==='bad-type'?'FIX [[4,"oops"]]':'PASS';
  });
  const worker={config:{model:'local-main',reasoning:'none'},launch:({prompt})=>{
    assert.deepEqual(JSON.parse(prompt).contract,fields);
    assert.equal(JSON.parse(JSON.parse(prompt).data).plan,'collect\ncheck each slot');
    return {state:'completed',result:{response:JSON.stringify({answer:{independent:'v',common:'v',alias:'v',enabled:'false',total:null}})}};
  }};
  const opts={list:()=>['inbox/public/example.md'],read:path=>({path,content:'v',hash:'one'}),
    promptHost:{worker:{runtimeId:'test',worker,journal:f.journal,guardResult(){}},binding:{workId:'work',revision:1}}};
  const a=await f.run(q,'good',opts);
  assert.equal(a.direct,'["v","v",false,7]',a.blocked);
  assert.deepEqual(a.boundary.normalized,[3]);
  assert.deepEqual(a.boundary.patched,[4]);
  assert.deepEqual(a.adoption.replaced,[3,4]);
  assert.deepEqual(a.boundary.issues.map(x=>x.cause),['format','missing']);
  for(mode of ['overwrite','bad-type']){
    const other=await f.run(q,mode,opts);
    assert.equal(other.error,mode==='overwrite'?'invalid-field-patch':'review-type');
    assert.equal(other.adoption.approved,false);
    recordFlow(f.directory,f.journal,'work',other,{requests:[]},'blocked');
    assert.ok(other.boundary.issues.some(x=>x.cause==='not-delivered'));
  }
});
test('paid execution never sends private material or papers',enabled,async t=>{
  const f=setup(t,()=>assert.fail('unexpected expert call'));
  const opts={paid:{},piCli:'unused',list:()=>['inbox/private.md'],read:path=>({path,content:'private',hash:'test'})};
  assert.match((await f.run('/協作 router general compare inbox','private',opts)).blocked,/授權/);
  assert.match((await f.run('/協作 router paper compare inbox','paper',opts)).blocked,/論文/);
});
