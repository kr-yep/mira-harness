import {existsSync,mkdirSync} from 'node:fs';
import {test,assert,call,lastResult,finish,getCurrentTools,join,readFileSync,setup,writeFileSync} from './main.shared.mjs';
import {gradeFlow,prepareFlow} from '../src/runtime/delegation/edge-flow.ts';
const releaseEngine=new URL('../target/release/'+(process.platform==='win32'?'mira-edge.exe':'mira-edge'),import.meta.url);
const enabled={skip:!existsSync(releaseEngine)};
async function fixture(t,responses){
  for(const name of ['MIRA_EDGE','MIRA_EDGE_FLOW']){
    const old=process.env[name];process.env[name]='1';
    t.after(()=>{if(old===undefined)delete process.env[name];else process.env[name]=old;});
  }
  const f=await setup(t,responses);
  const root=join(f.dir,'ws');mkdirSync(join(root,'inbox'),{recursive:true});
  writeFileSync(join(root,'inbox/a.txt'),'A 10\nB 37\nC 25');
  f.options.workspace={root,files:['inbox/a.txt'],writablePaths:['inbox/a.txt'],execution:'trusted-local',
    checks:[{id:'node',description:'version',executable:process.execPath,args:['--version'],timeoutMs:2000}]};
  await f.reopen();
  const read=name=>readFileSync(join(f.dir,name),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  return {f,rows:()=>read('edge-workflows.jsonl'),grades:()=>read('edge-grades.jsonl')};
}
test('without discussion seats, plain plans and summaries keep the configured model while explicit collaboration stays blocked',enabled,async t=>{
  const {f}=await fixture(t,[finish('plan'),finish('summary')]);
  assert.equal((await f.main.run('plan','請幫我規劃台南兩日遊')).message,'plan');
  assert.equal((await f.main.run('summary','summarize inbox/a.txt')).message,'summary');
  for(const [i,request] of ['/協作 dream general summarize inbox/a.txt','請 Gemini 負責規劃','需要獨立審查這份規劃'].entries()){
    assert.equal((await f.main.run('explicit-'+i,request)).state,'blocked',request);
  }
  assert.equal(f.main.usage().requestCount,2);
});
test('Main hands a prior E answer to a GPT-only paper turn and rejects a non-verdict from another Pi session',enabled,async t=>{
  const {f,rows}=await fixture(t,[]);
  const file=join(f.dir,'prompts.jsonl'),root=f.options.workspace.root;
  process.env.FAKE_PI_PROMPT_OUT=file;t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;});
  const view=()=>({routes:{openai:{state:'observed',stale:false,windows:[{id:'week',usedPercent:11}]}}});
  f.options.providerUsage={view,viewForAdmission:view,refresh:async()=>view()};
  f.options.agentRoutes=[{route:'pi-discuss',kind:'pi',executable:process.execPath,prefixArgs:[join(import.meta.dirname,'fixtures/fake-pi-rpc.mjs')],
    stateDir:join(f.dir,'pi-discuss'),grant:{id:'pd',expiresAt:Date.now()+60000,maxCalls:4,timeoutMs:60000,cwd:root,
      models:{'openai-codex/gpt-6.1-sol:high':'openai'}}}];
  f.options.approveAgent=route=>route==='pi-discuss';
  await f.reopen();
  const first=await f.main.run('base','請規劃資料清理步驟');
  assert.equal(first.state,'answered',first.message);
  const second=await f.main.run('sub','接著改成論文附錄');
  assert.equal(second.state,'blocked');
  assert.match(second.message,/review-unresolved/);
  const prompts=readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s));
  assert.equal(prompts.length,3);
  for(const prompt of prompts.slice(1))assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)).previous,
    {request:'請規劃資料清理步驟',reply:first.message});
  assert.match(prompts[2],/Independently check/);
  assert.equal(rows()[1].calls.length,2);
  assert.equal(rows()[1].center.paper,true);
  assert.equal(rows()[1].nodes[1].reportedModel,null);
});
test('Edge blocks a paper without a GPT seat and keeps scope after reopen without falling through to Main',enabled,async t=>{
  const {f}=await fixture(t,[]);
  const result=await f.main.run('paper','幫我規劃論文實驗');
  assert.equal(result.state,'blocked');
  assert.match(result.message,/GPT/);
  await f.reopen();
  const sub=await f.main.run('sub','/paid 繼續前面的工作');
  assert.equal(sub.state,'blocked');assert.match(sub.message,/GPT/);
  assert.equal(f.main.usage().requestCount,0);
});
test('CSV requests use the release aggregate on the whole authorized file',enabled,async t=>{
  const {f}=await fixture(t,[c=>{
    assert.ok(getCurrentTools(c.messages).some(tool=>tool.name==='edge_csv'));
    assert.match(JSON.stringify(c.messages.at(-1)),/wholeFile/);
    return call('edge_csv',{path:'inbox/a.csv',columns:['cost'],filters:{type:'x'},groupBy:'team'});
  },c=>{
    const [group]=lastResult(c);
    assert.deepEqual(group,{group:'blue',rows:2,columns:{cost:{numeric:2,sum:10,mean:5,min:2,max:8,minLines:[2],maxLines:[4]}}});
    return finish('5');
  }]);
  f.options.workspace.files.push('inbox/a.csv');
  writeFileSync(join(f.dir,'ws/inbox/a.csv'),'team,type,cost\nblue,x,2\nred,y,1\nblue,x,8\n');
  await f.reopen();
  assert.equal((await f.main.run('csv','查 inbox/a.csv 的 cost 平均，限 x')).message,'5');
});
test('stats computes over all JSON rows without Main, GPU or quota',enabled,async()=>{
  const flow=await prepareFlow({key:'c',requestId:'req',profile:'test',usage:()=>({requests:[]}),
    message:'/stats inbox/data.json {"columns":["k"],"pointer":"/rows","filters":{"kind":"a"}}',
    read:path=>({path,content:'{"rows":[{"kind":"a","k":7},{"kind":"a","k":5},{"kind":"b","k":30}]}',hash:'a'}),
    filter:s=>s,quota:()=>assert.fail(),batch:()=>assert.fail()});
  assert.equal(flow.plan.route,'stats');
  assert.equal(JSON.parse(flow.direct)[0].columns.k.mean,6);
});
test('no paid or GPU preparation when the selected Main has no remaining headroom',async()=>{
  const flow=await prepareFlow({key:'c',requestId:'req',profile:'test',usage:()=>({requests:[]}),
    message:'/paid 摘要 inbox/public/data.txt',read:path=>({path,content:'hello',hash:'foo'}),
    quota:async()=>({active:'openai',headroom:{main:0},band:20,blocked:'reserved'}),assertCurrent:()=>{},
    batch:()=>assert.fail('must not start local inference')});
  assert.equal(flow.blocked,'reserved');
  assert.deepEqual(flow.remote,[]);
});
test('literal search is local, replay safe and available to the next explicit followup',enabled,async t=>{
  const {f,rows}=await fixture(t,[c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/2｜B 37/);
    return finish('37');
  }]);
  const first=await f.main.run('one','/find inbox/a.txt B');
  assert.match(first.message,/2｜B 37/);
  assert.deepEqual(await f.main.run('one','/find inbox/a.txt B'),first);
  assert.equal(f.main.usage().requestCount,0);
  assert.equal(rows().length,1);
  await f.reopen();
  assert.equal((await f.main.run('next','剛才那筆多少？')).message,'37');
});
test('cold startup blocked, private file never goes to external free selector, lookup scope resets',enabled,async t=>{
  const {f,rows}=await fixture(t,[c=>{
    assert.ok(!getCurrentTools(c.messages).some(tool=>tool.name==='write_files'));
    assert.match(JSON.stringify(c.messages.at(-1)),/B 37/);
    return finish('37');
  },c=>{
    assert.ok(getCurrentTools(c.messages).length>6);
    return finish('ok');
  }]);
  assert.match((await f.main.run('gpu','/local 查 inbox/a.txt')).message,/不可用/);
  assert.match((await f.main.run('free','/free 不連外 查 inbox/a.txt')).message,/不可用/);
  assert.equal(f.main.usage().requestCount,0);
  assert.equal((await f.main.run('lookup','查 inbox/a.txt 的 B')).message,'37');
  assert.equal((await f.main.run('ordinary','Explain the plan')).message,'ok');
  assert.deepEqual(rows().map(r=>r.route),['unavailable','unavailable','rust','full']);
  assert.doesNotMatch(JSON.stringify(rows()),/B 37|inbox\/a.txt/);
});
test('paid dispatch requires installation approval and never overrides an offline request',enabled,async t=>{
  const {f,rows}=await fixture(t,[]);
  assert.match((await f.main.run('disabled','/paid 查 inbox/a.txt 的 B')).message,/不可用/);
  f.options.edgeRouter={piCli:'unused',free:false,paid:{directory:f.dir,monthlyMicros:1000000,perCallMicros:20000}};
  await f.reopen();
  assert.match((await f.main.run('private','/paid 不外傳 查 inbox/a.txt')).message,/不可用/);
  assert.match((await f.main.run('free-only','/free 查 inbox/a.txt')).message,/不可用/);
  assert.equal(f.main.usage().requestCount,0);
  assert.ok(rows().every(r=>r.route==='unavailable'&&!r.remote.length));
  assert.equal(existsSync(join(f.dir,'edge-openrouter-paid.sqlite')),false);
});
test('paired scores change the actual choice; declining quality restores the Rust path',enabled,async t=>{
  const {f,rows,grades}=await fixture(t,[finish('37'),finish('37'),finish('37')]);
  await f.main.run('one','查 inbox/a.txt 的 B');
  await f.main.run('rate','/評分 100');
  const ref=grades()[0];
  assert.equal(ref.quality,100);
  for(const caseId of ['p','q']){
    gradeFlow(f.dir,{...ref,caseId,route:'rust',tokens:200,fresh:150,wallMs:200},100);
    gradeFlow(f.dir,{...ref,caseId,route:'full',tokens:100,fresh:90,wallMs:100},100);
  }
  await f.main.run('two','查 inbox/a.txt 的 B');
  assert.equal(rows().at(-1).route,'full');
  gradeFlow(f.dir,{...ref,caseId:'q',route:'full',tokens:100,wallMs:100},50);
  await f.main.run('three','查 inbox/a.txt 的 B');
  assert.equal(rows().at(-1).route,'rust');
});
