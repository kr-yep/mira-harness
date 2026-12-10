import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,mkdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {mainRouteStatus,switchMainRoute,readMainRoutes,syncAllCandidates,judge,MAIN_ROUTES} from '../scripts/main-route.mjs';

function fixture(t,{current='openai-codex',routes=['local','openai','claude','agy']}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-main-route-'));
  t.after(()=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-route-'));rmSync(root,{recursive:true,force:true});});
  const config=provider=>({directory:root+'/state',workId:'one',grant:{id:'g-'+provider,provider,model:'m',expiresAt:1,maxCalls:1}});
  const files={openai:join(root,'openai.json'),local:join(root,'local.json'),claude:join(root,'claude.json'),agy:join(root,'agy.json')};
  writeFileSync(files.openai,JSON.stringify(config('openai-codex')));writeFileSync(files.local,JSON.stringify(config('local-openai')));
  writeFileSync(files.claude,JSON.stringify(config('claude-cli')));writeFileSync(files.agy,JSON.stringify(config('agy-cli')));
  const active=join(root,'host.json');writeFileSync(active,JSON.stringify(config(current)));
  const profilePath=join(root,'profile.json');
  const profile={config:active,mainRoutes:Object.fromEntries(routes.map(id=>[id,{config:files[id]}]))};
  writeFileSync(profilePath,JSON.stringify(profile));
  return {root,files,active,profilePath,profile};
}
const ok=reason=>({ok:true,reason:reason??'ok'});
const calls=[];
function deps(over={}){
  calls.length=0;
  return {manage:async(action)=>{calls.push(action);return action==='status'?{state:'running'}:{state:'stopped'};},hostArgs:['--config','x'],
    confirmStop:async()=>true,validate:async()=>({}),observe:async()=>ok(),transition:async(from,to)=>{calls.push('transition');return {state:'committed',from,to};},...over};
}

test('quota judge uses the same reserve rule as the runtime gate',()=>{
  const window=usedPercent=>({state:'observed',windows:[{id:'five_hour',usedPercent}]});
  assert.equal(judge(window(79)).ok,true);assert.equal(judge(window(80)).ok,false);assert.equal(judge(window(null)).ok,false);
  assert.equal(judge({state:'unreadable',windows:[]}).ok,false);assert.equal(judge({state:'observed',windows:[]}).ok,false);
  assert.equal(judge({state:'observed',windows:[{id:'a',usedPercent:10},{id:'b',usedPercent:95}]}).ok,false);
  assert.equal(judge({state:'observed',windows:[{id:'a',usedPercent:99,disabled:true},{id:'b',usedPercent:10}]}).ok,true);
});
test('route table accepts only known routes with an absolute candidate file',()=>{
  assert.deepEqual(readMainRoutes({}),{});
  for(const bad of [[],{codex:{config:'C:/x.json'}},{local:{config:'relative.json'}},{local:{config:'C:/x.json',extra:1}},{local:'C:/x.json'}])
    assert.throws(()=>readMainRoutes({mainRoutes:bad}),/invalid-main-routes/);
  assert.deepEqual(Object.keys(MAIN_ROUTES),['local','openai','claude','agy','openrouter']);assert.equal(readMainRoutes({mainRoutes:{agy:{config:'C:/x.json'}}}).agy.config,'C:/x.json');
});
test('syncAllCandidates copies shared settings and keeps each candidate’s Main fields',t=>{
  const f=fixture(t);
  const review=model=>({route:'local-review',grant:{models:{[model]:'local'}}});
  const shared={imageFetch:{enabled:true,allowedDomains:['upload.wikimedia.org'],outputDir:'inbox/images'},agentRoutes:[review('local-main')]};
  const main=(id,thinking)=>({grant:{model:id},localMain:{model:id},claudeCliMain:{model:id},agyCliMain:{model:id},thinking,mainModel:id});
  const source={...shared,...main('local-main','high')};
  writeFileSync(f.active,JSON.stringify(source));
  f.profile.mainRoutes.local.config=f.active;
  f.profile.mainRoutes.agy.config=join(f.root,'missing.json');
  for(const id of ['openai','claude'])
    writeFileSync(f.files[id],JSON.stringify({...main(id,'low'),agentRoutes:[review('old')]}));

  assert.deepEqual(syncAllCandidates(f.active,f.profile,()=>42),{synced:['openai','claude'],unchanged:[],missing:['agy']});
  for(const id of ['openai','claude']){
    assert.deepEqual(JSON.parse(readFileSync(f.files[id],'utf8')),{...shared,...main(id,'low')});
    assert.deepEqual(JSON.parse(readFileSync(f.files[id]+'.before-sync-42','utf8')).agentRoutes,[review('old')]);
  }
  assert.deepEqual(JSON.parse(readFileSync(f.active,'utf8')),source);
  assert.deepEqual(syncAllCandidates(f.active,f.profile),{synced:[],unchanged:['openai','claude'],missing:['agy']});
});
test('syncAllCandidates refuses a candidate in another directory',t=>{
  const f=fixture(t,{routes:['openai']});
  const other=join(f.root,'other');mkdirSync(other);
  const config=join(other,'openai.json');writeFileSync(config,'{}');
  f.profile.mainRoutes.openai.config=config;
  assert.throws(()=>syncAllCandidates(f.active,f.profile),/同一資料夾/);
  assert.equal(readFileSync(config,'utf8'),'{}');
});
test('status lists every route with its own gate, including agy',async t=>{
  const f=fixture(t,{routes:['local','openai']});
  const rows=await mainRouteStatus(f.profile,{validate:async()=>({}),observe:async id=>id==='local'?{ok:false,reason:'本地模型服務未執行'}:ok()});
  const by=Object.fromEntries(rows.map(r=>[r.id,r]));
  assert.equal(by.openai.state,'current');assert.equal(by.local.state,'blocked');assert.match(by.local.reason,/未執行/);
  assert.equal(by.claude.state,'unconfigured');assert.equal(by.agy.state,'unconfigured');
  const seen=[];await mainRouteStatus(fixture(t).profile,{validate:async()=>({}),observe:async id=>{seen.push(id);throw Error('boom');}});
  assert.deepEqual(seen.sort(),['agy','claude','local']);
  const failed=await mainRouteStatus(fixture(t).profile,{validate:async()=>({}),observe:async()=>{throw Error('boom');}});
  assert.equal(failed.find(r=>r.id==='claude').state,'blocked');
});
test('a mismatched or missing candidate is reported, never offered',async t=>{
  const f=fixture(t);writeFileSync(f.files.claude,JSON.stringify({directory:'x',grant:{provider:'openai-codex'}}));
  f.profile.mainRoutes.local={config:join(f.root,'missing.json')};
  const by=Object.fromEntries((await mainRouteStatus(f.profile,{validate:async()=>({}),observe:async()=>ok()})).map(r=>[r.id,r]));
  assert.equal(by.claude.state,'unavailable');assert.match(by.claude.reason,/不符/);assert.equal(by.local.state,'unavailable');
});
test('switching stops a running host only after confirmation and repoints the profile',async t=>{
  const f=fixture(t),result=await switchMainRoute(f.profilePath,f.profile,'claude',deps({now:()=>42}));
  assert.deepEqual(calls,['status','stop']);
  assert.equal(result.to,'claude-cli');assert.equal(result.from,'openai-codex');assert.equal(result.hostState,'stopped');
  assert.equal(JSON.parse(readFileSync(f.profilePath,'utf8')).config,f.files.claude);
  assert.equal(JSON.parse(readFileSync(f.profilePath+'.before-main-42','utf8')).config,f.active);
  assert.deepEqual(result.receipt,{state:'repointed'});
});
test('an offline host is switched without a stop call',async t=>{
  const f=fixture(t);await switchMainRoute(f.profilePath,f.profile,'local',deps({manage:async a=>{calls.push(a);return {state:'offline'};}}));
  assert.deepEqual(calls,['status']);
});
test('every refusal leaves the host running and the profile untouched',async t=>{
  const refuse=async(name,route,over,pattern,fx=fixture(t))=>{
    const before=readFileSync(fx.profilePath,'utf8');
    await assert.rejects(switchMainRoute(fx.profilePath,fx.profile,route,deps(over)),pattern,name);
    assert.equal(readFileSync(fx.profilePath,'utf8'),before,name);assert.ok(!calls.includes('transition'),name);
    assert.deepEqual(readdirSync(fx.root).filter(x=>x.includes('.before-main-')),[],name);
    return fx;
  };
  await refuse('agy without entry','agy',{},/沒有已核准/,fixture(t,{routes:['openai','claude']}));
  await refuse('no entry','local',{},/沒有已核准/,fixture(t,{routes:['openai']}));
  await refuse('same provider','openai',{},/目前已是/);
  await refuse('quota gate','claude',{observe:async()=>({ok:false,reason:'額度視窗 five_hour 已用 85%'})},/不能切換.*85%/);
  assert.ok(!calls.includes('stop'),'a blocked gate never stops the host');
  await refuse('declined','claude',{confirmStop:async()=>false},/已取消/);
  assert.ok(!calls.includes('stop'),'declined confirmation never stops the host');
  await refuse('stop unconfirmed','claude',{manage:async a=>{calls.push(a);return a==='status'?{state:'running'}:{state:'stopping'};}},/尚未確認/);
  await refuse('transitioning','claude',{manage:async a=>{calls.push(a);return {state:'starting'};}},/轉換狀態/);
  const other=fixture(t);const sub=join(other.root,'sub');mkdirSync(sub);writeFileSync(join(sub,'c.json'),readFileSync(other.files.claude));
  other.profile.mainRoutes.claude={config:join(sub,'c.json')};await refuse('other folder','claude',{},/同一資料夾/,other);
  const bad=fixture(t);writeFileSync(bad.files.claude,JSON.stringify({grant:{provider:'openai-codex'}}));await refuse('provider mismatch','claude',{},/不符/,bad);
});

// Owner 2026-12-07: the Gemini and OpenAI Mains pick a model and effort in the page instead of a pinned file value.
import {mainModelChoices,applyMainModel,currentMainModel} from '../scripts/main-route.mjs';
const lists={agy:['gemini-4-neon-low','gemini-4-neon-xhigh','gemini-5-neon-high','gemini-4-carbon-low','gemini-4-carbon-high','gemini-pro-orchestrator-neon'],
  openai:{'gpt-6.2-sol':['low','medium','high','xhigh','max'],'gpt-6.1-sol':['low','medium'],'gpt-6-luna':['low','medium','high']}};
test('model choices are the newest version of each family with the efforts it offers',async()=>{
  assert.deepEqual(await mainModelChoices('agy',{},{lists}),[
    {model:'gemini-5-neon',label:'Neon 5',note:'較深入，速度中等',efforts:['high']},
    {model:'gemini-4-carbon',label:'Carbon 4',note:'最深入，最慢',efforts:['low','high']}]);
  assert.deepEqual((await mainModelChoices('openai',{},{lists})).map(c=>[c.model,c.efforts.length]),[['gpt-6.2-sol',5],['gpt-6-luna',3]]);
  assert.deepEqual(await mainModelChoices('claude',{},{lists}),[]);
});
test('a picked model is written so the fields the loader compares agree',()=>{
  const agy=applyMainModel({grant:{id:'g',provider:'agy-cli',model:'gemini-4-argon-medium'},thinking:'medium',agyCliMain:{executable:'a.exe',model:'gemini-4-argon-medium',effort:'medium'}},
    'agy',{model:'gemini-4-neon',effort:'high'});
  assert.equal(agy.grant.model,'gemini-4-neon-high');assert.equal(agy.agyCliMain.model,'gemini-4-neon-high');
  assert.equal(agy.agyCliMain.effort,'high');assert.equal(agy.thinking,'high');assert.equal(agy.grant.id,'g');
  assert.deepEqual(currentMainModel('agy',agy),{model:'gemini-4-neon',effort:'high'});
  const openai=applyMainModel({grant:{provider:'openai-codex',model:'gpt-6.1-sol'},thinking:'medium'},'openai',{model:'gpt-6.2-sol',effort:'xhigh'});
  assert.deepEqual([openai.grant.model,openai.thinking],['gpt-6.2-sol','xhigh']);
  assert.throws(()=>applyMainModel({},'claude',{model:'x',effort:'low'}),/不能選型號/);
});
test('switching to a route with a picked model writes it into the candidate; a refusal puts the candidate back',async t=>{
  const f=fixture(t);
  await switchMainRoute(f.profilePath,f.profile,'agy',deps({now:()=>7,lists,choice:{model:'gemini-4-carbon',effort:'high'}}));
  const agy=JSON.parse(readFileSync(f.files.agy,'utf8'));
  assert.equal(agy.grant.model,'gemini-4-carbon-high');assert.equal(agy.thinking,'high');
  assert.equal(JSON.parse(readFileSync(f.profilePath,'utf8')).config,f.files.agy);
  const g=fixture(t),before=readFileSync(g.files.agy,'utf8');
  await assert.rejects(switchMainRoute(g.profilePath,g.profile,'agy',deps({lists,choice:{model:'gemini-4-carbon',effort:'high'},observe:async()=>({ok:false,reason:'額度不夠'})})),/額度不夠/);
  assert.equal(readFileSync(g.files.agy,'utf8'),before);
  await assert.rejects(switchMainRoute(g.profilePath,g.profile,'agy',deps({lists,choice:{model:'gemini-4-argon',effort:'medium'}})),/不在目前的清單/);
  await assert.rejects(switchMainRoute(g.profilePath,g.profile,'agy',deps({lists,choice:{model:'gemini-4-carbon',effort:'xhigh'}})),/沒有「xhigh」/);
  assert.equal(readFileSync(g.files.agy,'utf8'),before);assert.deepEqual(calls,[],'no refusal stopped the host');
});
test('the running Main can change model or effort: stop, rewrite with a backup, check it starts',async t=>{
  const f=fixture(t);
  const result=await switchMainRoute(f.profilePath,f.profile,'openai',deps({now:()=>9,lists,choice:{model:'gpt-6.2-sol',effort:'high'}}));
  assert.deepEqual(calls,['status','stop']);
  const active=JSON.parse(readFileSync(f.active,'utf8'));assert.deepEqual([active.grant.model,active.thinking],['gpt-6.2-sol','high']);
  assert.deepEqual(result.restore,[{from:f.active+'.before-model-9',to:resolve(f.active)}]);
  assert.equal(JSON.parse(readFileSync(f.profilePath,'utf8')).config,f.active,'the launcher profile still points at the same file');
  await assert.rejects(switchMainRoute(f.profilePath,f.profile,'openai',deps({lists,choice:{model:'gpt-6.2-sol',effort:'high'}})),/目前已經是這個型號/);
  const g=fixture(t),before=readFileSync(g.active,'utf8');
  await assert.rejects(switchMainRoute(g.profilePath,g.profile,'openai',deps({now:()=>3,lists,choice:{model:'gpt-6.2-sol',effort:'low'},validate:async()=>{throw Error('bad');}})),/無法啟動/);
  assert.equal(readFileSync(g.active,'utf8'),before,'a config that would not start is put back');
});

test('OpenRouter choices: only models that take tools, grouped by vendor, with price and the efforts each offers',async()=>{
  const m=(id,name,extra)=>({id,name,provider:'openrouter',cost:{input:0.89,output:1.5069},reasoning:true,thinkingLevelMap:{off:'none',low:null,medium:null,high:'high',xhigh:'xhigh',max:null},...extra});
  const lists={openrouterTools:new Set(['deepseek/deepseek-v4-pro','x/free']),openrouter:[m('deepseek/deepseek-v4-pro','DeepSeek: DeepSeek V4 Pro'),
    m('x/no-tools','X: No Tools'),m('x/free','X: Free',{cost:{input:0,output:0},reasoning:false})]};
  const choices=await mainModelChoices('openrouter',{},{lists});
  assert.deepEqual(choices,[
    {model:'deepseek/deepseek-v4-pro',group:'Deepseek',label:'DeepSeek V4 Pro',note:'每百萬 token：輸入 0.89、輸出 1.51 美元',efforts:['high','xhigh']},
    {model:'x/free',group:'X',label:'Free',note:'免費',efforts:['off']}]);
  const config=applyMainModel({grant:{provider:'openrouter',model:'old'},thinking:'medium'},'openrouter',{model:'deepseek/deepseek-v4-pro',effort:'xhigh'});
  assert.deepEqual(config,{grant:{provider:'openrouter',model:'deepseek/deepseek-v4-pro'},thinking:'xhigh'});
});
