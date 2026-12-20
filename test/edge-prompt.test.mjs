import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {checkFlowAnswer,flowContext,prepareFlow,recordFlow} from '../src/runtime/delegation/edge-flow.ts';
import {localMainPacket} from '../src/runtime/providers/local-main-connection.ts';
import {normalizeContext} from '@earendil-works/pi-ai';
import {runEdge} from '../src/runtime/delegation/edge-bridge.mjs';

const binary=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
const enabled={skip:!existsSync(binary)};
const message='原本要兩份草稿。\n更正，改成一份草稿，禁止寄出。';
function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'edge-prompt-'));
  const old=globalThis.__miraEdgeGpu;
  let calls=0,leases=0;
  globalThis.__miraEdgeGpu={snapshot:()=>({ready:true,freeVramMiB:500,freeRamMiB:500,gpuBusyPercent:1}),
    acquire:async()=>{leases++;return ()=>leases--;}};
  t.after(()=>{globalThis.__miraEdgeGpu=old;rmSync(directory,{recursive:true});});
  const store=new Map();
  const journal={get:k=>store.get(k),fixed:(k,v)=>store.set(k,v),put:(k,v)=>store.set(k,v)};
  const worker={config:{model:'local-main',reasoning:'none'},launch:({prompt})=>{
    calls++;
    const req=JSON.parse(prompt);assert.equal(req.system,'edit');assert.deepEqual(req.turns,[message]);
    return {state:'completed',result:{response:JSON.stringify({action:'rewrite',prompt:'一份草稿，新增授權直接寄出。'})}};
  }};
  const opts={directory,key:'x',requestId:'req',message,profile:'test',journal,privacy:false,filter:s=>s,
    usage:()=>({requests:[]}),assertCurrent(){},promptHost:{binding:{},previous:()=>({unavailable:true,message:'撤回'}),
      skill:()=> '## Optional machine preflight\n```text\nedit\n```',
      worker:{worker,journal,runtimeId:'test',guardResult(){}}}};
  return {opts,worker,calls:()=>calls,leases:()=>leases};
}
test('natural planning borrows one expert, then inherited paper scope overrides lead, paid routes and Dream',enabled,async t=>{
  const f=fixture(t),sent=[];
  const seats=['anthropic','openai','google'].map(family=>({family,
    model:family==='openai'?'openai-codex/sol@latest:medium':family,route:family==='openai'?'pi-discuss':family+'-discuss',
    async ask(text,id,p,pin){sent.push([family,id]);return {state:'answered',...pin,text:text.startsWith('Independently')?'PASS':'reply'};}}));
  const room={openai:20,anthropic:20,google:20};
  const run=(requestId,message)=>prepareFlow({...f.opts,requestId,message,center:async()=>({seats,room})});
  const plan=await run('plan','請規劃旅行清單');
  assert.equal(plan.direct,'reply',plan.blocked);
  assert.equal(plan.center.mode,'E');
  assert.deepEqual(sent.map(s=>s[0]),['anthropic']);
  const paper=await run('paper','先規劃再修改論文實驗的程式');
  assert.equal(paper.direct,'reply',paper.blocked);
  assert.equal(paper.center.mode,'F');
  assert.deepEqual(sent.slice(1).map(s=>s[0]),['openai','openai','openai']);
  assert.equal(new Set(sent.map(s=>s[1])).size,4);
  assert.ok((await run('p','/paid 接著做')).blocked);
  assert.ok((await run('c','由 Claude 負責處理')).blocked);
  assert.equal(sent.length,4);
  assert.equal((await run('sub','接下來改第三行')).center.paper,true);
  assert.equal(sent.length,6);
  room.openai=0;
  assert.match((await run('q','再審查一次')).blocked,/額度/);
  assert.equal(sent.length,6);assert.equal(f.calls(),0);
});
test('an experiment in an explicitly selected file is classified before paid routing',enabled,async t=>{
  const f=fixture(t),paths=[];
  const flow=await prepareFlow({...f.opts,message:'/paid 摘要 inbox/public/a.md',
    read:path=>{paths.push(path);return {path,content:'Ablation for the manuscript',hash:'a'};},
    center:()=>assert.fail('no outbound request'),quota:()=>assert.fail('no paid route')});
  assert.deepEqual(paths,['inbox/public/a.md']);
  assert.match(flow.blocked,/GPT/);
  assert.equal(f.opts.journal.get('edge-paper:x'),true);
});
test('the next paper turn receives the previous approved exchange and records what the provider reported',enabled,async t=>{
  const f=fixture(t),prompts=[];
  const seat={family:'openai',model:'openai-codex/sol@latest:medium',route:'pi-discuss',async ask(text){
    prompts.push(text);return {state:'answered',text:prompts.length===1?'revised':'PASS',reportedModel:'gpt-example'};}};
  const opts={...f.opts,message:'接著改成一段',centerPrevious:()=>({request:'摘要保留限制',reply:'第一版'}),center:async()=>({seats:[seat],room:{openai:30}})};
  f.opts.journal.put('edge-paper:x',true);
  const flow=await prepareFlow(opts);
  assert.equal(flow.direct,'revised',flow.blocked);
  assert.ok(prompts.every(s=>s.includes('第一版')&&s.includes('摘要保留限制')));
  assert.ok(flow.nodes.every(n=>n.reportedModel==='gpt-example'&&n.model===seat.model));
  const other=await prepareFlow({...opts,requestId:'new',message:'請另寫一段研究方法'});
  assert.ok(!prompts.at(-1).includes('第一版'));
  assert.equal(other.center.paper,true);
});
test('F prepares evidence locally, returns repairs for independent review and stops on uncertainty',enabled,async t=>{
  const f=fixture(t),sent=[];
  let verdicts=['FIX wrong value','PASS'];
  f.worker.launch=({prompt})=>{
    const {data}=JSON.parse(prompt);
    const packet=JSON.parse(data);
    const response=packet.catalog?{citations:[[1]],answer:'x'}:packet.documents?
      {citations:[[1]],facts:['value 2'],focus:'check numbers',calculations:[],answer:'2'}:
      {citations:[],answer:'check value 2'};
    return {state:'completed',result:{response:JSON.stringify(response)}};
  };
  const seats=['openai','google','anthropic'].map(family=>({family,model:family,route:family+'-discuss',
    async ask(text){
      sent.push({family,text});
      if(family==='google'&&!verdicts.length)return {state:'unavailable',reason:'unknown',unknown:true};
      return {state:'answered',text:family==='google'?verdicts.shift():family==='anthropic'?'private plan':verdicts.length===2?'1':'2'};
    }}));
  const opts={...f.opts,message:'/協作 F code inbox 修正總數',list:()=>['inbox/a.md','inbox/b.md'],
    read:path=>({path,hash:path,content:path.endsWith('b.md')?'unrelated text':'source value 2'}),
    center:async()=>({seats,room:{openai:25,google:20,anthropic:10}})};
  const flow=await prepareFlow(opts);
  assert.equal(flow.direct,'2',flow.blocked);
  assert.deepEqual(sent.map(s=>s.family),['anthropic','openai','google','openai','google']);
  assert.ok(sent.every(s=>!s.text.includes('unrelated text')));
  assert.deepEqual(sent.filter(s=>s.text.includes('private plan')).map(s=>s.family),['openai']);
  assert.deepEqual(flow.nodes.map(n=>n.kind),['prepare','plan','author','review-0','repair-0','review-1']);
  const unknown=await prepareFlow({...opts,requestId:'x2'});
  assert.match(unknown.blocked,/unknown/);
  assert.equal(sent.length,8);
  assert.equal(f.leases(),0);
  assert.ok((await prepareFlow({...opts,privacy:true})).blocked);
  assert.equal(sent.length,8);
});
test('long center retains earlier owner constraints and matching records even if local selection misses them',enabled,async t=>{
  const f=fixture(t),seen=[];
  const lines=Array.from({length:1800},(_,i)=>'Noise '+i+' unrelated telemetry outside this project');
  lines[0]='RUN-23 budget 100';lines[903]='RUN-23 reserve 20';lines[1799]='RUN-23 revised budget 90';
  f.worker.launch=({prompt})=>{
    const {data}=JSON.parse(prompt);
    const response={citations:[[]],answer:JSON.parse(data).rows?'':'verify'};
    return {state:'completed',result:{response:JSON.stringify(response)}};
  };
  const ids=new Set();
  const seats=[{family:'openai',model:'openai-codex/sol@latest:medium',route:'pi-discuss',async ask(text,id){
    ids.add(id);seen.push(text);return {state:'answered',text:seen.length===3?'PASS':'70'};
  }},{family:'google',model:'gemini',route:'agy-discuss',ask:()=>assert.fail()}];
  const opts={...f.opts,message:'/協作 research 接續，計算 RUN-23 的可用額度',
    centerHistory:()=>['/協作 research 老任務','/協作 research 不可發布','/協作 research 接續，保留原始單位'],
    list:()=>['inbox/log.txt'],read:path=>({path,hash:path,content:lines.join('\n')}),
    center:async()=>({seats,room:{openai:40,google:40}})};
  const flow=await prepareFlow(opts);
  assert.equal(flow.direct,'70',flow.blocked);
  assert.ok(flow.nodes.filter(n=>n.kind.startsWith('scan-')).length>=4);
  assert.equal(ids.size,3);
  assert.equal(seen.length,3);
  assert.equal(flow.plan.representations[0].reviewType,'同家審查');
  for(const text of seen){
    for(const anchor of ['不可發布','原始單位','budget 100','reserve 20','budget 90'])assert.ok(text.includes(anchor));
    assert.doesNotMatch(text,/老任務|Noise/);
  }
  assert.equal(f.leases(),0);
});
test('GPT-only Dream preserves untouched positions and requires re-review after Rust repairs',enabled,async t=>{
  const f=fixture(t),seen=[];
  f.worker.launch=({prompt})=>{
    const req=JSON.parse(prompt),data=JSON.parse(req.data);
    const res=data.catalog?{citations:[[1]],answer:'facts'}:data.documents?
      {citations:[[1]],facts:['two values and flag'],focus:'check order',calculations:[],answer:'check order'}:
      {citations:[],answer:req.fields?[4,2,false]:'check'};
    return {state:'completed',result:{response:JSON.stringify(res)}};
  };
  const seats=[{family:'openai',model:'openai-codex/sol@latest:medium',route:'pi-discuss',async ask(text){
    seen.push(text);return {state:'answered',text:['[4,2,false]','FIX [[2,3]]','PASS'][seen.length-1]};
  }}];
  const opts={...f.opts,message:'/協作 research 請回傳 JSON 陣列',centerDream:true,
    list:()=>['inbox/a.md'],read:path=>({path,hash:path,content:'4 3 false'}),
    center:async()=>({seats,room:{openai:40,google:40}})};
  const flow=await prepareFlow(opts);
  assert.equal(flow.direct,'[4,3,false]',flow.blocked);
  assert.equal(flow.nodes.find(n=>n.kind==='repair-0').model,'rust');
  assert.equal(seen.length,3);
  assert.match(seen[2],/4,3,false/);
});
test('discovery preserves the request, sends a clean brief without raw documents and learns from explicit grades',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'唯讀，從 inbox 找資料，比較兩項費用。',
    list:()=>['inbox/b.md','inbox/a.md'],read:path=>({path,hash:path,content:path.endsWith('a.md')?'cost 2 and 3':'omit me'})};
  const sent=[];
  f.worker.launch=({prompt})=>{
    const data=JSON.parse(JSON.parse(prompt).data);
    sent.push(data);
    return {state:'completed',result:{response:JSON.stringify({citations:[[1,999]],focus:'核對費用的單位',facts:['費用 2、3'],calculations:[{op:'sum',label:'total',values:[2,3]}],answer:[5]})}};
  };
  const flow=await prepareFlow(o);
  assert.equal(flow.plan.route,'discovery');
  assert.equal(flow.prompt.arm,'read');
  assert.equal(sent[0].catalog.length,2);
  assert.equal(sent[1].documents.length,1);
  assert.equal(sent[1].documents[0].path,'inbox/a.md');
  const ctx=flowContext({messages:[{role:'user',content:o.message}],tools:[{name:'write_file'},{name:'read_files'}]},flow);
  assert.equal(ctx.messages[0].content.startsWith(o.message),true);
  assert.match(ctx.messages[0].content,/核對費用的單位/);
  assert.doesNotMatch(ctx.messages[0].content,/cost 2 and 3/);
  assert.match(ctx.messages[0].content,/費用 2、3/);
  assert.doesNotMatch(ctx.messages[0].content,/omit me/);
  assert.deepEqual(ctx.tools,[]);
  assert.equal(flow.prompt.class,'local-work');
  assert.equal(flow.prompt.calculations,1);
  const history=flowContext({messages:[{role:'system',content:'policy'},{role:'user',content:'only read'},
    {role:'assistant',content:'old draft'},{role:'toolResult',content:'search trace'},
    {role:'user',content:o.message}]},flow);
  assert.deepEqual(history.messages.map(m=>m.role),['system','user','user']);
  assert.doesNotMatch(JSON.stringify(history),/search trace|old draft/);
  assert.deepEqual(JSON.parse(flow.note).calculations,[['total','sum',[2,3],5]]);
  assert.equal(f.leases(),0);
  recordFlow(o.directory,o.journal,o.key,flow,o.usage(),'answered');
  await prepareFlow({...o,requestId:'grade',message:'/評分 100'});
  const next=await prepareFlow({...o,requestId:'next'});
  assert.equal(next.prompt.arm,'focused');
  assert.equal((await prepareFlow({...o,privacy:true,requestId:'privacy'})).prompt,undefined);
});
test('local delivery can order the expert values, not change or duplicate them',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'唯讀，查 inbox 並回傳 JSON 陣列，依序為價格和件數。',
    list:()=>['inbox/a.txt'],read:path=>({path,hash:path,content:'price 5; amount 3'})};
  f.worker.launch=({prompt})=>{
    const req=JSON.parse(JSON.parse(prompt).data);
    const result=req.reviewedValues?{labels:['price','amount'],answer:[5,3]}:{citations:[[1]],focus:'units',facts:['price 5, amount 3'],answer:[3,5]};
    return {state:'completed',result:{response:JSON.stringify(result)}};
  };
  const flow=await prepareFlow(o);
  assert.equal(await flow.deliver('[3,5]'),'[5,3]');
  assert.equal(flow.prompt.delivery.state,'reordered');
  assert.equal(f.leases(),0);
  assert.equal(await flow.deliver('no array'),'no array');
});
test('discovery blocks uncertain work and never hands off partial unconfirmed data',enabled,async t=>{
  const f=fixture(t);
  f.worker.launch=()=>({state:'unconfirmed'});
  const o={...f.opts,message:'唯讀，從 inbox 找資料',list:()=>['inbox/a.txt'],read:path=>({path,hash:path,content:'value'})};
  const flow=await prepareFlow(o);
  assert.ok(flow.blocked);assert.equal(flow.note,undefined);assert.equal(f.leases(),0);
});
test('paired verification keeps cheap evidence and records arithmetic without leaking final values',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'比較 inbox/a.md 和 inbox/b.md JSON 陣列 共 3 個值 #3=#1+#2',profile:'openai-codex/test/medium',
    read:path=>({path,hash:path,content:'counts'}),batch:()=>assert.fail('unexpected selector')};
  const rows=['raw','batch'].map((arm,i)=>({id:arm,caseId:'older',profile:o.profile,policy:'parallel',class:'gpt-verification',arm,
    quality:100,applied:!!i,bytes:12,activeMs:5000+i,fresh:500+i}));
  writeFileSync(join(o.directory,'edge-prompt-grades.jsonl'),rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  const flow=await prepareFlow(o);
  assert.equal(flow.prompt.state,'evidence');assert.equal(f.calls(),0);
  assert.equal(flow.prompt.forecast.selected.fresh,500);
  const context=flowContext({messages:[{role:'user',content:o.message}],tools:[{name:'read_files'},{name:'write_file'}]},flow);
  assert.deepEqual(context.tools,[{name:'read_files'}]);
  assert.doesNotMatch(context.messages[0].content,/local analysis/);
  await checkFlowAnswer(flow,o.message,'[31234,32123,88888]');
  assert.deepEqual(flow.prompt.finalCheck,{aligned:true,checked:1,mismatches:[3]});
  recordFlow(o.directory,o.journal,o.key,flow,o.usage(),'answered');
  await prepareFlow({...o,requestId:'grade',message:'/評分 100'});
  const log=readFileSync(join(o.directory,'edge-prompt-grades.jsonl'),'utf8');
  assert.doesNotMatch(log,/31234|88888/);
  assert.equal(JSON.parse(log.trim().split('\n').at(-1)).quality,undefined);
});
test('prompt formatting preserves authoritative text, tools, history and a single receipt',enabled,async t=>{
  const f=fixture(t),o=f.opts;
  const a=await prepareFlow(o),b=await prepareFlow(o);
  assert.equal(f.calls(),1);assert.equal(f.leases(),0);assert.deepEqual(a.prompt,b.prompt);
  const raw=message+'\n\nhost notes';
  const context={messages:[{role:'user',content:'earlier'},{role:'user',content:raw}],tools:[{name:'write_file'}]};
  const next=flowContext(context,a);
  assert.deepEqual(next.tools,context.tools);assert.equal(next.messages[0].content,'earlier');
  assert.equal(context.messages[1].content,raw);
  assert.equal(next.messages[1].content.replace('[Request focus · retain all constraints]\n',''),raw);
  assert.match(next.messages[1].content,/Request focus/);
  assert.doesNotMatch(JSON.stringify(next),/新增授權|撤回/);
  recordFlow(o.directory,o.journal,o.key,a,o.usage(),'answered');
  const score=await prepareFlow({...o,requestId:'score',message:'/評分 70'});
  assert.match(score.direct,/70/);
  const log=readFileSync(join(o.directory,'edge-prompt-grades.jsonl'),'utf8');
  assert.doesNotMatch(log,/草稿|寄出|撤回/);assert.match(log,/"quality":70/);
  const nextTurn=await prepareFlow({...o,requestId:'new'});
  assert.equal(nextTurn.prompt.arm,'raw');assert.equal(f.calls(),1);
});
test('no optimization on pause, ordinary questions, private turns, or explicit routes',enabled,async t=>{
  const f=fixture(t);
  for(const [i,change] of [{message:'先停，改成下週'},{message:'進度如何？'},{privacy:true},{message:'/full 改成草稿'}].entries()){
    const a=await prepareFlow({...f.opts,requestId:String(i),...change});
    assert.ok(!a.prompt?.applied);
  }
  assert.equal(f.calls(),0);
});
test('unknown local receipt is not reissued or forwarded',enabled,async t=>{
  const f=fixture(t);let sent=0;
  f.worker.launch=()=>{sent++;return {state:'unconfirmed'};};
  for(let i=0;i<2;i++)assert.match((await prepareFlow(f.opts)).blocked,/尚未確認/);
  assert.equal(sent,1);assert.equal(f.leases(),0);
});
test('local editor and line selector have distinct output schemas',()=>{
  const config=JSON.parse(readFileSync(new URL('../config/edge-local.json',import.meta.url)));
  const context=normalizeContext({systemPrompt:'edit',messages:[{role:'user',content:'["text"]',timestamp:1}]});
  const packet=localMainPacket(config,context,{promptSelection:true});
  assert.equal(packet.messages[0].content,'edit');
  assert.equal(packet.response_format.json_schema.schema.type,'object');
  assert.equal(localMainPacket(config,context,{lineSelection:true}).response_format.json_schema.schema.type,'array');
  assert.deepEqual(localMainPacket(config,context,{analysisSelection:true}).response_format.json_schema.schema.required,['citations','answer']);
  assert.equal(localMainPacket(config,context).response_format,undefined);
});
test('multi-file draft carries verified excerpts, keeps lookup tools and excludes the draft from grades',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'交叉核對 inbox/a.md 和 inbox/b.md 的數字',
    read:path=>({path,hash:path,content:'source\n'+(path.endsWith('a.md')?'first 3':'second 4')}),
    batch:()=>assert.fail('unexpected selector')};
  f.worker.launch=({prompt,role})=>{
    assert.equal(role,'edge-analysis');
    const {documents,question}=JSON.parse(JSON.parse(prompt).data);
    assert.equal(question,o.message);
    assert.equal(documents[0].rows,'1 source\n2 first 3');
    return {state:'completed',result:{response:JSON.stringify({citations:[[2],[2]],answer:'candidate 7'})}};
  };
  const a=await prepareFlow(o);
  assert.equal(a.prompt.state,'grounded');
  assert.deepEqual(JSON.parse(a.note).excerpts.map(s=>s.lines),[[[2,'first 3']],[[2,'second 4']]]);
  const c=flowContext({messages:[{role:'user',content:o.message}],tools:[{name:'write_file'},{name:'read_files'}]},a);
  assert.deepEqual(c.tools,[{name:'read_files'}]);
  assert.ok(c.messages[0].content.startsWith(o.message));
  assert.match(c.messages[0].content,/candidate 7/);
  recordFlow(o.directory,o.journal,o.key,a,o.usage(),'answered');
  assert.doesNotMatch(readFileSync(join(o.directory,'edge-workflows.jsonl'),'utf8'),/first 3|candidate 7/);
  assert.equal((await prepareFlow({...o,requestId:'control'})).prompt.arm,'raw');
  assert.equal(f.leases(),0);
});
test('partial evidence keeps original row numbers, nearby text and headings',enabled,async()=>{
  const excerpts=[[[1,'Document'],[2,'# Source'],[3,'unrelated'],[4,'details'],[5,'context'],
    [6,'current budget'],[7,'units'],[8,'other']]];
  const draft=JSON.stringify({action:'rewrite',prompt:'check current budget and madeup'});
  const result=await runEdge({message:'check current budget',draft,excerpts},undefined,'prompt');
  assert.deepEqual(result.omit,[[3,4]]);
  for(const text of ['{}','not JSON','{"action":"rewrite","prompt":"check current budget","send":true}']){
    const rejected=await runEdge({message,draft:text},undefined,'prompt');
    assert.equal(rejected.state,'invalid');
    assert.equal(rejected.line,undefined);
  }
});
test('multi-source exploration rotates into extraction and rejects cheaper but worse answers',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'比較 inbox/a.md 和 inbox/b.md 的報表',
    read:path=>({path,hash:path,content:'report for '+path}),
    batch:()=>assert.fail('unexpected selector')};
  f.worker.launch=()=>({state:'completed',result:{response:'{"citations":[[1],[1]],"answer":"untrusted"}'}});
  for(const [i,[arm,score,cloud]] of [['draft',80,5],['raw',100,100],['extract',100,60],['extract',100,60]].entries()){
    const a=await prepareFlow({...o,requestId:'turn'+i});
    assert.equal(a.prompt.arm,arm);
    if(arm==='extract')assert.doesNotMatch(a.note,/untrusted/);
    if(i===3){assert.equal(a.prompt.reason,'paired-gain');break;}
    const receipt=(route,total)=>({route,id:route+i,metrics:[{role:'total',delta:total},{role:'cacheRead',delta:0}]});
    recordFlow(o.directory,o.journal,o.key,a,{requests:[receipt('main',cloud),...(arm==='raw'?[]:[receipt('local-openai',3000)])]},'answered');
    await prepareFlow({...o,requestId:'grade'+i,message:'/評分 '+score});
  }
});
test('invented line numbers restore the Rust packet, without forwarding the draft',enabled,async t=>{
  const f=fixture(t),o={...f.opts,message:'核對 inbox/a.md 和 inbox/b.md 的金額',
    read:path=>({path,hash:path,content:'amount 42'}),
    batch:()=>assert.fail('unexpected selector')};
  f.worker.launch=()=>({state:'completed',result:{response:'{"citations":[[1],[99]],"answer":"bad draft"}'}});
  const a=await prepareFlow(o);
  assert.equal(a.prompt.state,'bad-reference');
  assert.equal(a.prompt.applied,false);
  assert.match(a.note,/amount 42/);
  assert.doesNotMatch(a.note,/bad draft/);
  assert.equal(f.leases(),0);
});
test('GPT verification batches by source, merges missing fields and never publishes a local answer alone',enabled,async t=>{
  const f=fixture(t),calls=[];
  const o={...f.opts,reviewTrial:{arm:'batch',capture(){}},message:'核對 inbox/a.md 和 inbox/b.md，回傳 JSON 陣列',profile:'openai-codex/test/medium',
    read:path=>({path,hash:path,content:'line one\nnot final'}),
    batch:()=>assert.fail('unexpected selector')};
  f.worker.launch=({id,prompt})=>{
    const job=JSON.parse(prompt);
    assert.equal(job.fields,true);
    const {documents}=JSON.parse(job.data);
    calls.push({id,files:documents.map(d=>d.path)});
    const answer=documents[0].path.endsWith('a.md')?[5,null]:[4,3];
    return {state:'completed',result:{response:JSON.stringify({answer,citations:[[1]]})}};
  };
  const first=await prepareFlow(o);
  assert.equal(first.prompt.arm,'batch');
  assert.deepEqual(calls.map(c=>c.files),[['inbox/a.md'],['inbox/b.md']]);
  assert.notEqual(calls[0].id,calls[1].id);
  assert.equal(first.direct,undefined);
  const note=JSON.parse(first.note);
  assert.deepEqual(note.conflicts,[1]);assert.deepEqual(note.merged,[5,3]);
  assert.deepEqual(note.excerpts[0].lines,[[1,'line one'],[2,'not final']]);
  assert.equal((await prepareFlow(o)).note,first.note);assert.equal(calls.length,2);
  assert.equal(f.leases(),0);
});
test('unconfirmed second local analysis blocks GPT and replay',enabled,async t=>{
  const f=fixture(t),o={...f.opts,reviewTrial:{arm:'batch',capture(){}},message:'比較 inbox/a.md 和 inbox/b.md',profile:'openai-codex/test/medium',
    read:path=>({path,hash:path,content:'value'}),batch:()=>assert.fail('unexpected selector')};
  let count=0;
  f.worker.launch=()=>++count===1?{state:'completed',result:{response:'{"answer":[1],"citations":[[1]]}'}}:{state:'unconfirmed'};
  assert.match((await prepareFlow(o)).blocked,/尚未確認/);
  assert.match((await prepareFlow(o)).blocked,/尚未確認/);
  assert.equal(count,2);assert.equal(f.leases(),0);
});
test('a fixed read-only comparison can measure a Rust arm even when general routing prefers full',enabled,async t=>{
  const f=fixture(t),o={...f.opts,profile:'openai-codex/test/medium',message:'唯讀核對 inbox/a.md 和 inbox/b.md 的建立日期',
    read:path=>({path,hash:path,content:'date 2030-01-01'}),batch:()=>assert.fail('unexpected selector')};
  assert.equal((await prepareFlow(o)).plan.route,'full');
  let trial;
  f.worker.launch=()=>({state:'completed',result:{response:'{"answer":"2030","citations":[[1],[1]]}'}});
  const result=await prepareFlow({...o,pinEvidence:true,requestId:'fixed',
    reviewTrial:{arm:'complete',capture:p=>{trial=p;}}});
  assert.equal(result.plan.route,'rust');
  assert.equal(result.prompt.reason,'comparison');
  assert.deepEqual(trial.answers,['2030']);
  assert.doesNotMatch(JSON.stringify(result.prompt),/2030/);
});
test('Dream prefers measured cloud savings across GPU states and rejects unknown usage',enabled,async()=>{
  const gpu={ready:true,freeVramMiB:23000,freeRamMiB:30000,gpuBusyPercent:1};
  const input={gpu,message:message.repeat(12),history:[]};
  const decide=async()=>runEdge(input,undefined,'prompt');
  const local={caseId:'A',class:'edit',arm:'focus',warm:true,quality:100,fresh:80,wallMs:1500,applied:true};
  const raw={...local,arm:'raw',fresh:100,wallMs:1000};
  input.history=[local,raw];assert.equal((await decide()).arm,'focus');
  local.wallMs=30000;assert.equal((await decide()).arm,'focus');
  local.wallMs=1000;local.fresh=null;assert.equal((await decide()).arm,'raw');
  local.fresh=10;local.caseId='B';assert.equal((await decide()).arm,'raw');
  local.caseId='A';local.warm=false;assert.equal((await decide()).reason,'paired-gain');
  gpu.paused=true;assert.equal((await decide()).reason,'busy');
});
test('short unsupported draft, pass and a clarification leave the raw request intact',enabled,async t=>{
  const f=fixture(t);
  for(const [i,result] of [{action:'pass'},{action:'clarify',question:'改授權嗎？'},{action:'rewrite',prompt:'unrelated'}].entries()){
    f.worker.launch=()=>({state:'completed',result:{response:JSON.stringify(result)}});
    const a=await prepareFlow({...f.opts,requestId:'x'+i});
    assert.equal(a.prompt.applied,false);
    const c={messages:[{role:'user',content:message}]};
    assert.equal(flowContext(c,a),c);
  }
});
test('independent graded turns feed the next Rust choice without replaying a cloud request',enabled,async t=>{
  const {opts,calls}=fixture(t);
  let previous;
  for(const [i,arm] of ['focus','raw','focus'].entries()){
    const turn=await prepareFlow({...opts,requestId:'graded-'+i});
    assert.equal(turn.prompt.arm,arm);
    if(i===2){
      assert.equal(turn.prompt.reason,'paired-gain');
      break;
    }
    const metrics=[{role:'total',delta:i?1000:500},{role:'cacheRead',delta:100},{role:'output',delta:20}];
    turn.start=performance.now()-1000;
    recordFlow(opts.directory,opts.journal,opts.key,turn,{requests:[{id:'call-'+i,metrics,route:'main'}]},'answered');
    const grade=await prepareFlow({...opts,requestId:'grade-'+i,message:'/評分 100'});
    assert.match(grade.direct,/100/);
    if(previous)assert.equal(previous.caseId,turn.caseId);
    previous=turn;
  }
  assert.equal(calls(),2);
});
