import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {QuotaReserveGate} from '../src/runtime/usage/quota-reserve.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {DatabaseSync} from 'node:sqlite';

const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastResult=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const usage=used=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
  maxAgeMs:600000,refreshAllowedInMs:0,routes:{openai:{state:'observed',stale:false,windows:[{id:'5h',usedPercent:used},{id:'week',usedPercent:10}]}}});

async function setup(t,responses,{used=30,reviewer=false,unread=false,open=true}={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-agent-route-'));const root=join(dir,'ws');const cand=join(dir,'cand');const state=join(dir,'state');
  for(const d of [root])rmSync(d,{recursive:true,force:true});
  (await import('node:fs')).mkdirSync(root);writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  const source=join(dir,'source.txt');writeFileSync(source,'requirement');
  const faux=fauxProvider({api:'main-test',tokensPerSecond:0});faux.setResponses(responses);
  const models=createModels();models.setProvider(faux.provider);
  let observed=used,read=!unread;
  const unreadView=()=>({...usage(observed),state:'not-queried',routes:{openai:{state:'unavailable',stale:true,ageMs:null,windows:[]}}});
  const monitor={view:()=>read?usage(observed):unreadView(),viewForAdmission(route){const current=this.view();return {...current,routes:current.routes[route]?{[route]:current.routes[route]}:{}};},refresh:async()=>{read=true;return usage(observed);}};
  const options={directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:8},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[{id:'unit',description:'a must be 1',executable:process.execPath,args:['-e',"process.exit(require('fs').readFileSync('a.ts','utf8').includes('a=1')?0:1)"],timeoutMs:5000}]},
    providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),
    agentRoutes:[{route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:state,loopChecks:['unit'],maxRepairs:2,
      ...(reviewer?{reviewer:{route:'pi-review',model:'openai-codex/gpt-6.1-sol:high'}}:{}),
      grant:{id:'agent',expiresAt:Date.now()+60000,maxCalls:3,timeoutMs:60000,cwd:root,models:{'openai-codex/gpt-6.1-sol:medium':'openai'},
        candidateWorkspace:{root:cand}}},
      ...(reviewer?[{route:'pi-review',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'review-state'),
        grant:{id:'review',expiresAt:Date.now()+60000,maxCalls:2,timeoutMs:60000,cwd:root,models:{'openai-codex/gpt-6.1-sol:high':'openai'}}}]:[])],
    approveAgent:(route,attempt)=>route==='pi-agent'&&attempt.model==='openai-codex/gpt-6.1-sol:medium'||route==='pi-review'&&attempt.model==='openai-codex/gpt-6.1-sol:high'};
  const main=open?await openMain(options):undefined;
  t.after(async()=>{await main?.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-agent-route-'));rmSync(dir,{recursive:true,force:true});});
  return {dir,root,cand,main,faux,options,setUsed:v=>{observed=v;}};
}

test('Main dispatches one child-agent task; the child edits, the host checks it on the copy, Main receives one loop receipt',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a={turn};\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  let ticket,resources,firstContext,completed,withHistory;
  const collect=()=>call('collect_agent',{requestId:ticket.requestId,waitMs:60000});
  const f=await setup(t,[c=>{firstContext=JSON.stringify(c);return call('read_resources',{});},c=>{resources=lastResult(c);
    return call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1',files:['a.ts'],role:'coder'});},
  c=>{ticket=lastResult(c);return collect();},
  c=>{assert.equal(lastResult(c).state,'completed');return collect();},
  c=>{assert.equal(lastResult(c).state,'completed');return collect();},
  c=>{completed=lastResult(c);return call('read_resources',{});},
  c=>{withHistory=lastResult(c);return fauxAssistantMessage(JSON.stringify({state:completed.state,response:completed.response}));}]);
  const out=await f.main.run('one','fix a');
  assert.match(firstContext,/Child agents: start_agent returns at once/,'Main is told how child agents work');
  const agents=resources.workers.agents['pi-agent'];
  assert.equal(agents.agent,'openai');
  assert.equal(agents.availability['openai-codex/gpt-6.1-sol:medium'].quotaRoute,'openai');
  assert.equal(agents.availability['openai-codex/gpt-6.1-sol:medium'].reserve.ok,true);
  const model='openai-codex/gpt-6.1-sol:medium';
  assert.equal(Object.hasOwn(agents.availability[model],'pastResults'),false);
  const history=withHistory.workers.agents['pi-agent'].availability[model];
  const fullHistory=f.main.status().resources.workers.agents['pi-agent'].availability[model];
  assert.equal(history.pastResults.completed,1);
  assert.deepEqual(history.pastResults,fullHistory.pastResults);
  const {note,...timings}=fullHistory.pastDurations;
  assert.match(note,/p95/);
  assert.deepEqual(history.pastDurations,timings);
  const card=resources.modelGuidance.profiles['pi-agent'].find(c=>c.model==='gpt-6.1-sol');
  assert.ok(card?.taskFit.length,'Main actually receives model-specific task fit through its tool result');
  assert.ok(card.sources.some(s=>s.includes('/gpt-6.1-sol')));
  assert.match(firstContext,/read_resources lists the models you can delegate to now/);
  const done=JSON.parse(out.message);assert.equal(done.state,'completed',out.message.slice(0,500));
  // Turn 1 writes a=1, which passes the host check on the first round: no repair needed.
  assert.equal(done.response.split('\n').pop(),'Checks: passed. Review: none configured.');
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n','Main still owns publication; source untouched');
});

test('Main receives native Fable task guidance without prices and hides it at the quota reserve',async t=>{
  let resources,context;const f=await setup(t,[c=>{context=JSON.stringify(c);return call('read_resources',{});},
    c=>{resources=lastResult(c);return fauxAssistantMessage('selection inspected');}],{open:false});
  let used=10;
  const view=()=>{const snapshot=usage(used);return {...snapshot,routes:{claude:snapshot.routes.openai}};};
  const monitor={view,viewForAdmission:()=>view(),refresh:async()=>view()};
  f.options.providerUsage=monitor;f.options.quotaReserve=new QuotaReserveGate(monitor);
  f.options.agentRoutes=[{...f.options.agentRoutes[0],kind:'claude',route:'claude-agent',
    grant:{...f.options.agentRoutes[0].grant,models:{'claude-fable-5-2:high':'claude'}}}];
  const main=await openMain(f.options);
  try{
    await main.run('eligible','Choose a suitable delegate for multi-step research.');
    assert.ok(resources.workers.agents['claude-agent'].models['claude-fable-5-2:high']);
    const card=resources.modelGuidance.profiles['claude-agent'].find(c=>c.model==='claude-fable-5-2');
    assert.ok(card.taskFit.some(s=>s.includes('研究')));
    assert.doesNotMatch(JSON.stringify(resources.modelGuidance),/apiReference|inputUsd|outputUsd|cachedInputUsd/);
    assert.match(context,/never by price/);
    used=80;
    f.faux.setResponses([call('read_resources',{}),c=>{resources=lastResult(c);
      return fauxAssistantMessage('reserve inspected');}]);
    await main.run('reserve','Check currently eligible delegates.');
    assert.equal(resources.workers.agents['claude-agent'].models['claude-fable-5-2:high'],undefined);
    assert.ok(!Object.values(resources.modelGuidance.profiles).flat().some(c=>c.model==='claude-fable-5-2'));
  }finally{await main.close();}
});

test('after checks pass, the host sends the candidate to a separately admitted reviewer route, depth 1',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  let resources;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1',files:['a.ts']}),
    c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000}),
    c=>{const r=lastResult(c);return call('read_resources',{});},
    c=>{resources=lastResult(c);const r=JSON.parse(JSON.stringify(c.messages.filter(m=>m.role==='toolResult').at(-2).content[0].text));
      return fauxAssistantMessage(r);}],{reviewer:true});
  const out=await f.main.run('one','fix a');
  const collected=JSON.parse(out.message);assert.equal(collected.state,'completed',out.message.slice(0,400));
  assert.match(collected.response.split('\n').pop(),/^Checks: passed\. Review: approved by .*\(openai\) \[同家審查\]\.$/);
  assert.equal(resources.workers.agents['pi-review'],undefined,'reviewers are not offered to Main as tools');
  assert.ok(!resources.tools.includes('start_pi_review'));
});

test('Main reads a child-agent file and applies the child result; a path the child did not change is refused by name',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  let ticket,missing,candidate,applied,refusedLeft;const text=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1',files:['a.ts']}),
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    ()=>call('apply_agent_files',{requestId:ticket.requestId,paths:['b.ts']}),
    c=>{missing=text(c);refusedLeft=readFileSync(join(f.root,'a.ts'),'utf8');return call('read_agent_file',{requestId:ticket.requestId,path:'a.ts'});},
    c=>{candidate=lastResult(c);return call('apply_agent_files',{requestId:ticket.requestId,paths:['a.ts']});},
    c=>{applied=lastResult(c);return fauxAssistantMessage('applied');}]);
  await f.main.run('one','fix a');
  assert.match(missing,/not-changed-by-agent/);
  assert.equal(refusedLeft,'export const a=0;\n','the refused call wrote nothing');
  assert.deepEqual(candidate,{path:'a.ts',content:'export const a=1;\n',created:false},'the model sees content, never a hash');
  assert.deepEqual(applied.written,['a.ts'],JSON.stringify(applied));
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
});

test('a child send is refused at the owner 20% reserve before any process starts',async t=>{
  let refused;
  const f=await setup(t,[call('read_resources',{}),c=>{
    assert.ok(lastResult(c).workers.agents['pi-agent'].models['openai-codex/gpt-6.1-sol:medium']);
    f.setUsed(80);return call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'x',files:['a.ts']});},
    c=>{refused=JSON.stringify(c.messages.at(-1));return fauxAssistantMessage('reserve');}]);
  assert.equal((await f.main.run('one','go')).state,'answered');
  assert.match(refused,/quota-reserve-reached:5h:80%>=80%/);
  const db=new DatabaseSync(join(f.options.directory,'agy.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) n FROM agy_attempts').get().n,0,'refusal reserves no worker attempt');}
  finally{db.close();}
});

test('Main choices omit exhausted OpenAI, retain Claude, and restore only after observed recovery',async t=>{
  const openai='openai-codex/gpt-6.1-sol:medium',claude='anthropic/claude-sonnet-5-5:high';
  const snapshots=used=>({...usage(used),routes:{...usage(used).routes,
    claude:{state:'observed',stale:false,windows:[{id:'week',usedPercent:12}]}}});
  let snapshot=snapshots(84),refreshes=0,recovered=false;
  const hidden=c=>{const r=lastResult(c),agent=r.workers.agents['pi-agent'];
    assert.equal(Object.hasOwn(agent.models,openai),false);assert.equal(Object.hasOwn(agent.availability,openai),false);
    assert.ok(agent.models[claude]);assert.equal(agent.availability[claude].reserve.ok,true);
    assert.ok(r.providerUsage.routes.openai,'blocked-provider diagnostics remain visible');
  };
  const f=await setup(t,[call('read_resources',{}),
    c=>{hidden(c);snapshot.routes.openai={...snapshot.routes.openai,stale:true,
      windows:[{id:'week',usedPercent:84,resetsAt:'2000-01-01T00:00:00.000Z'}]};return call('read_resources',{});},
    c=>{hidden(c);snapshot.routes.openai={state:'unavailable',stale:true,windows:[],lastKnown:snapshot.routes.openai};return fauxAssistantMessage('still reserved');},
    call('read_resources',{}),
    c=>{hidden(c);recovered=true;return call('refresh_provider_usage',{});},
    c=>{assert.equal(lastResult(c).routes.openai.windows[0].usedPercent,10);return call('read_resources',{});},
    c=>{const agent=lastResult(c).workers.agents['pi-agent'];assert.ok(agent.models[openai]);assert.ok(agent.models[claude]);
      assert.equal(agent.availability[openai].reserve.ok,true);return fauxAssistantMessage('choices checked');}],{open:false});
  f.options.agentRoutes[0].grant.models[claude]='claude';
  const monitor={view:()=>snapshot,viewForAdmission:()=>snapshot,refresh:async()=>{refreshes++;snapshot=snapshots(recovered?10:84);return snapshot;}};
  f.options.providerUsage=monitor;f.options.quotaReserve=new QuotaReserveGate(monitor);
  const main=await openMain(f.options);
  try{assert.equal((await main.run('choices','Choose an eligible delegate without dispatching.')).message,'still reserved');
    assert.equal((await main.run('recheck','Check whether the quota has recovered.')).message,'choices checked');
    assert.equal(refreshes,3,'two stale observations refresh before selection; explicit recovery reads once; fresh selections reuse observations');
    snapshot=snapshots(84);const status=await main.status();
    assert.ok(status.resources.workers.agents['pi-agent'].models[openai],'host diagnostics retain configured models');
  }finally{await main.close();}
});

test('Main refreshes an unread quota before offering choices and reuses fresh observations',async t=>{
  const id='openai-codex/gpt-6.1-sol:medium';let reads=0,refreshes=0,queried=false;
  const view=()=>queried?usage(92):{...usage(0),state:'not-queried',routes:{openai:{state:'unavailable',stale:true,windows:[]}}};
  const monitor={view,viewForAdmission:()=>view(),refresh:async()=>{refreshes++;queried=true;return view();}};
  const inspect=c=>{const r=lastResult(c);reads++;assert.equal(r.workers.agents['pi-agent'].models[id],undefined);
    assert.equal(r.providerUsage.routes.openai.windows[0].usedPercent,92);
    return reads===1?call('read_resources',{}):fauxAssistantMessage('quota checked');};
  const f=await setup(t,[call('read_resources',{}),inspect,inspect],{open:false});
  f.options.providerUsage=monitor;f.options.quotaReserve=new QuotaReserveGate(monitor);
  const main=await openMain(f.options);
  try{assert.equal(refreshes,0,'opening Main does not query accounts');
    await main.run('fresh-selection','Choose a currently eligible delegate.');
    assert.equal(reads,2);assert.equal(refreshes,1);assert.equal(main.status().workers.length,0);
  }finally{await main.close();}
});

test('complete three-provider model guidance survives the real harness output boundary',async t=>{
  const cards=JSON.parse(readFileSync(new URL('../config/model-selection-cards.json',import.meta.url),'utf8')).cards;
  const levels=['low','medium','high','xhigh','max'];
  const models=(provider,kind)=>Object.fromEntries(cards.filter(c=>c.provider===provider).flatMap(c=>levels.map(e=>[
    kind==='pi'?provider+'/'+c.model+':'+e:kind==='agy'?c.model+'-'+e:c.model+':'+e,kind==='pi'?'openai':kind==='agy'?'gemini':'anthropic'])));
  let frame;
  const f=await setup(t,[call('read_resources',{}),c=>{frame=c.messages.findLast(m=>m.role==='toolResult');
    return fauxAssistantMessage('complete selection received');}],{open:false});
  const pi=f.options.agentRoutes[0];pi.grant.models=models('openai-codex','pi');
  f.options.agentRoutes.push({...pi,route:'claude-agent',kind:'claude',stateDir:join(f.dir,'native-state'),
    grant:{...pi.grant,id:'native-agent',models:models('anthropic','claude'),candidateWorkspace:{root:join(f.dir,'native-candidate')}}});
  f.options.workerGrant={id:'agy',models:models('google','agy'),maxCalls:3,expiresAt:Date.now()+60000,timeoutMs:30000,
    executable:process.execPath,cwd:f.root,candidateWorkspace:{root:join(f.dir,'agy-candidate')},persistent:true};
  f.options.approveWorker=()=>false;
  const snapshot={...usage(20),routes:{...usage(20).routes,claude:{state:'observed',stale:false,windows:[
    {id:'five_hour',usedPercent:2,remainingPercent:98,resetsAt:'2099-01-01T00:00:00.000Z'},
    {id:'seven_day',usedPercent:12,remainingPercent:88,resetsAt:'2099-01-01T00:00:00.000Z'},
    {id:'model-scoped-0',usedPercent:5,remainingPercent:95,resetsAt:'2099-01-01T00:00:00.000Z',label:'Fable'},
    ...Array.from({length:61},(_,i)=>({id:'model-scoped-'+(i+1),usedPercent:8,remainingPercent:92,
      resetsAt:'2099-01-01T00:00:00.000Z',label:'Model '+(i+1)}))]},
    agy:{state:'observed',stale:false,windows:[{id:'week',usedPercent:14}]}}};
  const monitor={view:()=>snapshot,viewForAdmission:()=>snapshot,refresh:async()=>snapshot};
  f.options.providerUsage=monitor;f.options.quotaReserve=new QuotaReserveGate(monitor);
  const main=await openMain(f.options);try{const outcome=await main.run('full-catalog','Choose using the full current catalog.');
    assert.equal(outcome.state,'answered',JSON.stringify(outcome));assert.equal(outcome.message,'complete selection received');
    assert.ok(!frame.content.some(b=>b.type==='text'&&b.text.includes('[warn] Output truncated')),'all choices and cards must reach Main');
    const serialized=frame.content.find(b=>b.type==='text').text;
    const full=main.status().resources,fullBytes=Buffer.byteLength(JSON.stringify(full)),slimBytes=Buffer.byteLength(serialized);
    t.diagnostic(JSON.stringify({modelFacingBytes:slimBytes,statusBytes:fullBytes,configuredCards:cards.length,quotaWindows:64}));
    assert.ok(Buffer.byteLength(serialized)<48000,'leave headroom below the harness output limit');
    assert.ok(slimBytes<=fullBytes*0.85,'the model gets a materially smaller payload for the same available catalog');
    const r=JSON.parse(serialized);
    for(const key of ['providerUsage','tools','ecoTiers','taskRouting'])assert.deepEqual(r[key],full[key]);
    for(const key of ['provider','model','thinking'])assert.equal(r.main[key],full.main[key]);
    for(const key of ['observedAt','reviewRequired','guidance'])assert.deepEqual(r.modelGuidance[key],full.modelGuidance[key]);
    assert.ok(Buffer.byteLength(JSON.stringify(r.modelGuidance))<Buffer.byteLength(JSON.stringify(full.modelGuidance))*0.8);
    assert.equal(Object.hasOwn(r,'modelSelection'),false);
    assert.equal(Object.keys(r.workers.agents['pi-agent'].models).length,Object.keys(models('openai-codex','pi')).length);
    assert.equal(Object.keys(r.workers.agents['claude-agent'].models).length,Object.keys(models('anthropic','claude')).length);
    assert.equal(Object.keys(r.workers.agy.models).length,Object.keys(models('google','agy')).length);
    assert.equal(Object.values(r.modelGuidance.profiles).flat().length,cards.length);
    assert.ok(r.modelGuidance.profiles['claude-agent'].some(c=>c.model==='claude-fable-5-2'));
    assert.equal(r.providerUsage.routes.claude.windows.length,64);

  }finally{await main.close();}
});

test('Main writing by hand cannot bypass a configured child review or change its approved bytes',async t=>{
  t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  for(const scenario of [
    {child:'export const a=2;\n',staged:'export const a=1;\n',allowed:false},
    {child:'export const a=1;\n',staged:'export const a=1; // unreviewed change\n',allowed:false},
    {child:'export const a=1;\n',staged:'export const a=1;\n',allowed:true},
  ]){
    process.env.FAKE_PI_EDIT='a.ts='+scenario.child;
    let ticket,written;
    const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],files:['a.ts']}),
      c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
      ()=>call('read_files',{paths:['a.ts']}),
      ()=>call('write_files',{files:[{path:'a.ts',content:scenario.staged}]}),
      c=>{written=lastResult(c);return fauxAssistantMessage('qualification ends here');}],{reviewer:true});
    await f.main.run('review-gate','Make a equal 1 with independent review.');
    if(scenario.allowed){assert.deepEqual(written.written,['a.ts'],JSON.stringify(written));assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),scenario.staged);}
    else{assert.deepEqual(written.written,[]);assert.equal(written.review?.state,'not-reviewed',JSON.stringify(written));assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');}
  }
});

test('a child review still running when Main replies stays attached to the request that dispatched it',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  let ticket,gate;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],files:['a.ts']}),
    c=>{ticket=lastResult(c);return fauxAssistantMessage('Started; continue?');},
    ()=>{writeFileSync(gate,'release');return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    ()=>fauxAssistantMessage('collected')],{reviewer:true,open:false});
  gate=join(f.dir,'check-release');
  f.options.workspace.checks[0].args=['-e',`const fs=require('fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);process.exit(0);}},20);`];
  const main=await openMain(f.options);try{
  assert.equal((await main.run('old','Fix a with review')).state,'answered');
  assert.equal((await main.run('new','Collect the earlier task')).state,'answered');
  const db=new DatabaseSync(join(f.dir,'main','main.sqlite'),{readOnly:true});
  try{
    const get=key=>{const row=db.prepare('SELECT value FROM state WHERE key=?').get(key);return row&&JSON.parse(row.value);};
    const latest=get('agent-publication-review:work:old:latest');
    assert.equal(latest.state,'approved');assert.equal(latest.attemptId,ticket.requestId);
    assert.equal(get('agent-publication-review:work:new:latest'),undefined);
  }finally{db.close();}
  }finally{await main.close();}
});

test('the child receives the owner request verbatim inside the host frame, with withheld segments redacted and Main notes last',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';const out=join(tmpdir(),'mira-prompt-'+process.pid+'-'+Date.now()+'.jsonl');
  process.env.FAKE_PI_PROMPT_OUT=out;t.after(()=>{delete process.env.FAKE_PI_EDIT;delete process.env.FAKE_PI_PROMPT_OUT;rmSync(out,{force:true});});
  let listed,ticket;
  const f=await setup(t,[call('read_owner_request',{}),
    c=>{listed=lastResult(c);return call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',files:['a.ts'],withhold:['t1.2'],constraints:[],brief:'Answer in the report: is a used elsewhere?'});},
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    ()=>fauxAssistantMessage('collected')]);
  await f.main.run('one','Make a equal 1 in a.ts.\nMy bank PIN is 4321.\nKeep the export name.');
  assert.deepEqual(listed.turns[0].segments.map(s=>s.id),['t1.1','t1.2','t1.3']);
  const prompt=JSON.parse(readFileSync(out,'utf8').split('\n')[0]);
  assert.match(prompt,/forwarded verbatim by the host/);
  assert.match(prompt,/Make a equal 1 in a\.ts\.\n\[withheld by Main\]\nKeep the export name\./);
  assert.ok(!prompt.includes('4321'),'withheld text never reaches the child');
  const notes=prompt.indexOf("Main's notes"),owner=prompt.indexOf('Keep the export name.'),boundary=prompt.indexOf('Host candidate workspace boundary');
  assert.ok(owner>0&&notes>owner&&boundary>notes,'owner words, then Main notes, then the host boundary');
});

test('workspace body reads are served with child routes configured and no dispatch',async t=>{
  const text=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
  let first;
  const f=await setup(t,[call('read_files',{paths:['a.ts']}),
    c=>{first=text(c);return fauxAssistantMessage('read');}]);
  await f.main.run('one','fix a');
  assert.match(first,/export const a=0/,'the first read is served');
  assert.doesNotMatch(first,/read-before-dispatch/);
});

test('read gate is keyed on the root request: a context-handoff revision after a dispatch can still review sources',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  const text=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
  const request='Make a equal 1. Keep all work local.';let ticket,after;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],files:['a.ts']}),
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    ()=>call('checkpoint_work',{note:'Child finished; next review a.ts against the request.',quotes:[{source:'current-request',quote:'Keep all work local.'}]}),
    c=>call('request_context_handoff',{noteId:lastResult(c).id,reason:'continue the review from this note'}),
    ()=>call('read_files',{paths:['a.ts']}),
    c=>{after=text(c);return fauxAssistantMessage('reviewed');}],{open:false});
  const service=new MainService({inboxFile:join(f.dir,'inbox.sqlite'),openWork:()=>openMain(f.options)});
  try{await service.submit('chat','one','work',request,1);await service.waitForIdle();
    assert.equal((await service.status('work')).main.binding.revision,2,'the handoff produced a continuation revision');}
  finally{await service.close();}
  assert.match(after??'',/export const a=0/,after?.slice(0,300));
});

test('read_resources resolves unread quota before selection and an eligible child starts',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  let resources,ticket;
  const f=await setup(t,[call('read_resources',{}),
    c=>{resources=lastResult(c);return call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1',files:['a.ts']});},
    c=>{ticket=lastResult(c);return fauxAssistantMessage('started');}],{unread:true});
  await f.main.run('one','fix a');
  const reserve=resources.workers.agents['pi-agent'].availability['openai-codex/gpt-6.1-sol:medium'].reserve;
  assert.equal(reserve.ok,true,JSON.stringify(reserve));assert.equal(resources.providerUsage.routes.openai.windows[0].usedPercent,30);
  assert.match(ticket.requestId??'',/./,JSON.stringify(ticket).slice(0,300));
});

test('a forwarding dispatch without withhold is refused as malformed, so a planned withhold cannot be silently dropped',async t=>{
  let refused;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',files:['a.ts']}),
    c=>{refused=JSON.stringify(c.messages.findLast(m=>m.role==='toolResult'));return fauxAssistantMessage('stopped');}]);
  await f.main.run('one','Make a equal 1 in a.ts.');
  assert.match(refused,/withhold/,'the schema error names the missing withhold field');
  assert.match(refused,/isError.:true/);
});

test('offline child and reviewer receive retained constraints and long tail corrections, including on a follow-up',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';
  process.env.FAKE_PI_RESPONSE='detail '.repeat(2800)+'REPORT TAIL: preserve exports';
  const out=join(tmpdir(),'mira-handoff-'+process.pid+'-'+Date.now()+'.jsonl');process.env.FAKE_PI_PROMPT_OUT=out;
  t.after(()=>{for(const key of ['FAKE_PI_EDIT','FAKE_PI_RESPONSE','FAKE_PI_PROMPT_OUT'])delete process.env[key];rmSync(out,{force:true});});
  const model='openai-codex/gpt-6.1-sol:medium';let ticket,refused,collected;
  const redaction={withhold:['t1.1','t1.2'],constraints:[{segment:'t1.1',quote:'週三前交付且只用假的 callback。'}]};
  const f=await setup(t,[call('start_agent',{agent:'openai',model,files:['a.ts'],withhold:redaction.withhold}),
    c=>{refused=JSON.stringify(c.messages.findLast(m=>m.role==='toolResult'));return call('start_agent',{agent:'openai',model,files:['a.ts'],...redaction});},
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    ()=>call('message_agent',{requestId:ticket.requestId,...redaction,brief:'Follow-up: also preserve the export name.'}),
    c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000}),
    c=>{collected=lastResult(c);return fauxAssistantMessage('offline inspection only');}],{reviewer:true});
  const request='週三前交付且只用假的 callback。\n我週四去面試。\n'+'background '.repeat(3300)+'\nFINAL CORRECTION: keep a.ts exports.';
  await f.main.run('one',request);
  assert.match(refused,/owner-request-constraints-required/);
  assert.equal(collected.state,'completed',JSON.stringify(collected).slice(0,400));
  const prompts=readFileSync(out,'utf8').trim().split('\n').map(JSON.parse);
  const reviews=prompts.filter(p=>p.startsWith('You are an independent reviewer'));
  assert.equal(prompts.length,4,'only two admitted child turns and two reviews; rejected dispatch sends nothing');
  assert.equal(reviews.length,2);
  for(const prompt of prompts){assert.ok(prompt.includes('週三前交付且只用假的 callback。'));assert.ok(prompt.includes('FINAL CORRECTION: keep a.ts exports.'));assert.ok(!prompt.includes('面試'));}
  for(const prompt of reviews)assert.ok(prompt.includes('REPORT TAIL: preserve exports'));
  assert.ok(reviews[1].includes('Follow-up: also preserve the export name.'));
});

test('oversize review packet is unavailable without starting a reviewer or clipping the report',async t=>{
  const out=join(tmpdir(),'mira-review-limit-'+process.pid+'-'+Date.now()+'.jsonl');process.env.FAKE_PI_PROMPT_OUT=out;
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;rmSync(out,{force:true});});
  let collected;const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],files:['a.ts']}),
    c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000}),
    c=>{collected=lastResult(c);return fauxAssistantMessage('review too large');}],{reviewer:true});
  writeFileSync(join(f.root,'a.ts'),'export const a=1;\n'+' '.repeat(199*1024));
  const result=await f.main.run('one','background '.repeat(5900)+'\nFINAL: make a equal 1');
  assert.ok(collected,JSON.stringify(result));
  assert.equal(collected.state,'completed');const line=collected.response.split('\n').pop();
  assert.match(line,/Review: unavailable \(.*review-packet-too-large.*\); this is not an approval\./,line);
  assert.equal(readFileSync(out,'utf8').trim().split('\n').length,1,'only the fake child started');
});

test('after a subscription route reaches its reserve, a paid OpenRouter model is refused in its place for the rest of that request',async t=>{
  const paid='openrouter/deepseek/deepseek-v4-flash:low';let refused,fallback;
  const text=c=>JSON.stringify(c.messages.at(-1));
  const f=await setup(t,[],{open:false});
  f.options.agentRoutes[0].grant.models[paid]='openrouter';
  f.options.openRouterBudget={monthlyLimitMicros:50_000_000,agentAllowanceMicros:1_000_000,piCli:'C:/pi/cli.js'};
  const admit=f.options.approveAgent;f.options.approveAgent=(route,attempt)=>admit(route,attempt)||route==='pi-agent'&&attempt.model===paid;
  f.faux.setResponses([()=>{f.setUsed(80);return call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'x',files:['a.ts']});},
    c=>{refused=text(c);return call('start_agent',{agent:'openai',model:paid,withhold:[],brief:'x',files:['a.ts']});},
    c=>{fallback=text(c);return fauxAssistantMessage('stopped');}]);
  const main=await openMain(f.options);
  try{
    await main.run('one','go');
    assert.match(refused,/quota-reserve-reached/);
    assert.match(fallback,/paid-fallback-refused/,fallback.slice(0,400));
  }finally{await main.close();}
  const db=new DatabaseSync(join(f.options.directory,'agy.sqlite'),{readOnly:true});
  try{assert.equal(db.prepare('SELECT count(*) n FROM agy_attempts').get().n,0,'neither attempt started a child');}
  finally{db.close();}
});
