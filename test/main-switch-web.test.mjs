import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {syncCandidate} from '../scripts/main-route.mjs';
import {runMainSwitch} from '../scripts/main-switch.mjs';
import {webMainRoutes} from '../scripts/web-main-routes.mjs';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';

function folder(t){const root=mkdtempSync(join(tmpdir(),'mira-switch-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;}
const write=(path,value)=>{writeFileSync(path,JSON.stringify(value));return path;};
const read=path=>JSON.parse(readFileSync(path,'utf8'));

test('a candidate takes every shared setting from the running config and keeps only its own Main fields',t=>{
  const root=folder(t);
  const from=write(join(root,'daily.json'),{directory:'D',workId:'w',memory:{file:'m.sqlite'},quotaReservePercent:30,
    grant:{provider:'local-openai'},localMain:{baseUrl:'http://127.0.0.1:1/v1'}});
  const to=write(join(root,'claude.json'),{directory:'D',workId:'w',grant:{provider:'claude-cli'},claudeCliMain:{executable:'claude'},stale:true});
  assert.equal(syncCandidate(from,to,()=>42),true);
  assert.deepEqual(read(to),{directory:'D',workId:'w',memory:{file:'m.sqlite'},quotaReservePercent:30,grant:{provider:'claude-cli'},claudeCliMain:{executable:'claude'}});
  assert.ok(readdirSync(root).includes('claude.json.before-sync-42'),'the previous candidate is kept');
  assert.equal(syncCandidate(from,to,()=>43),false,'an up-to-date candidate is left alone');
  assert.ok(!readdirSync(root).includes('claude.json.before-sync-43'));
});

function profile(t,provider='local-openai'){
  const root=folder(t),config=write(join(root,'daily.json'),{grant:{provider}});
  const access=write(join(root,'access.json'),{}),tail=write(join(root,'tailscale.exe'),{});
  const path=write(join(root,'profile.json'),{config,accessFile:access,tailscaleExe:tail,port:8787,externalOrigin:'https://desktop.example.ts.net',qwenService:{createScript:'x'}});
  return {root,path,config,log:join(root,'main-switch.log')};
}
const lines=log=>readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line).state);

test('the page switch stops Qwen when leaving it and starts the host with the new Main',async t=>{
  const p=profile(t),steps=[];
  const claude=write(join(p.root,'claude.json'),{grant:{provider:'claude-cli'}});
  const result=await runMainSwitch(p.path,'claude','remote',p.log,{manage:async()=>({state:'offline'}),
    switchRoute:async path=>{steps.push('switch');write(path,{...read(path),config:claude});return {profileBackup:path+'.bak'};},
    qwen:async action=>{steps.push('qwen-'+action);},start:async(profile,remote)=>{steps.push('start:'+read(profile.config).grant.provider+':'+remote);}});
  assert.deepEqual(result,{state:'running'});assert.deepEqual(steps,['switch','qwen-stop','start:claude-cli:true']);
  assert.deepEqual(lines(p.log),['switching','running']);
});
test('a refused switch brings the host back with the Main it had',async t=>{
  const p=profile(t),steps=[];
  const result=await runMainSwitch(p.path,'agy','local',p.log,{manage:async action=>{steps.push(action);return {state:'offline'};},
    switchRoute:async()=>{throw Error('每週額度已用 85%');},qwen:async()=>{steps.push('qwen');},start:async()=>{steps.push('start');}});
  assert.deepEqual(result,{state:'refused'});assert.deepEqual(steps,['status','start'],'Qwen is left alone');
  const last=JSON.parse(readFileSync(p.log,'utf8').trim().split('\n').at(-1));assert.equal(last.error,'每週額度已用 85%');
});
test('if the new Main does not start, the old profile is put back and started',async t=>{
  const p=profile(t,'claude-cli'),started=[];
  const backup=p.path+'.bak';writeFileSync(backup,readFileSync(p.path));
  const local=write(join(p.root,'local.json'),{grant:{provider:'local-openai'}});
  const result=await runMainSwitch(p.path,'local','remote',p.log,{manage:async()=>({state:'offline'}),
    switchRoute:async path=>{write(path,{...read(path),config:local});return {profileBackup:backup};},qwen:async()=>{},
    start:async profile=>{started.push(read(profile.config).grant.provider);if(started.length===1)throw Error('model did not load');}});
  assert.deepEqual(result,{state:'restored'});assert.deepEqual(started,['local-openai','claude-cli']);
  assert.equal(read(p.path).config,p.config);assert.deepEqual(lines(p.log),['switching','start-failed','restored']);
});

test('the page lists usable routes and refuses a switch while Mira is working, to the current Main, or to a blocked route',async t=>{
  const p=profile(t);let busy=true;const launched=[];
  const rows=[{id:'local',label:'本機模型',state:'current',reason:'目前使用中。'},{id:'claude',label:'Claude',state:'available',reason:'額度還夠。'},
    {id:'agy',label:'Gemini',state:'blocked',reason:'每週額度已用 85%，碰到保留給你的 20%。'},{id:'openai',label:'OpenAI',state:'unconfigured',reason:''}];
  const routes=webMainRoutes(p.path,{mode:'remote',directory:p.root,busy:()=>busy,observe:async()=>rows,launch:async(...args)=>launched.push(args),now:()=>Date.parse('2026-12-02T12:00:00Z')});
  assert.deepEqual((await routes.status()).map(row=>[row.id,row.state]),[['local','current'],['claude','available'],['agy','blocked']]);
  assert.match((await routes.change('claude')).reason,/這輪做完才能切換/);busy=false;
  assert.match((await routes.change('local')).reason,/目前已經是/);
  assert.match((await routes.change('agy')).reason,/碰到保留給你的 20%/);
  assert.match((await routes.change('openai')).reason,/沒有這個主模型/);
  assert.equal(launched.length,0);
  assert.deepEqual(await routes.change('claude'),{ok:true,switching:'claude',label:'Claude'});
  assert.equal(launched.length,1);assert.deepEqual(launched[0][0].slice(1),[p.path,'claude','remote',join(p.root,'main-switch.log')]);
  assert.equal(routes.last(),null);
  appendFileSync(join(p.root,'main-switch.log'),JSON.stringify({at:'2026-12-02T11:50:00Z',route:'claude',state:'running'})+'\n');
  assert.equal(routes.last().state,'running');
  appendFileSync(join(p.root,'main-switch.log'),JSON.stringify({at:'2026-12-02T11:00:00Z',route:'claude',state:'running'})+'\n');
  assert.equal(routes.last(),null,'an old result is not shown');
});

test('the page offers each route its model choices and passes a picked model and effort to the switch',async t=>{
  const p=profile(t);const launched=[];
  const rows=[{id:'local',label:'本機模型',state:'current',reason:'目前使用中。'},{id:'agy',label:'Gemini',state:'available',reason:'額度還夠。'}];
  write(p.config,{grant:{provider:'local-openai',model:'Qwen'},thinking:'medium'});
  const agyConfig=write(join(p.root,'agy.json'),{grant:{provider:'agy-cli',model:'gemini-4-argon-medium'},agyCliMain:{model:'gemini-4-argon-medium',effort:'medium'},thinking:'medium'});
  write(p.path,{...read(p.path),mainRoutes:{agy:{config:agyConfig}}});
  const routes=webMainRoutes(p.path,{mode:'remote',directory:p.root,busy:()=>false,observe:async()=>rows,launch:async(...args)=>launched.push(args),
    choicesOf:async id=>id==='agy'?[{model:'gemini-4-neon',label:'Neon 4',note:'',efforts:['low','high']}]:[]});
  const status=await routes.status();
  assert.deepEqual(status.find(r=>r.id==='agy'),{id:'agy',label:'Gemini',state:'available',reason:'額度還夠。',model:'gemini-4-argon',effort:'medium',
    choices:[{model:'gemini-4-neon',label:'Neon 4',note:'',efforts:['low','high']}]});
  assert.equal(status.find(r=>r.id==='local').choices,undefined);
  assert.match((await routes.change('agy',{model:'gemini-4-argon',effort:'medium'})).reason,/不在目前的清單/);
  assert.match((await routes.change('agy',{model:'gemini-4-neon',effort:'medium'})).reason,/沒有這個思考強度/);
  assert.deepEqual(await routes.change('agy',{model:'gemini-4-neon',effort:'high'}),{ok:true,switching:'agy',label:'Gemini · Neon 4 · high'});
  assert.deepEqual(launched[0][0].slice(1),[p.path,'agy','remote',join(p.root,'main-switch.log'),'gemini-4-neon','high']);
});
test('a failed start after a model change puts the changed Main config back too',async t=>{
  const p=profile(t,'openai-codex'),started=[];
  write(p.config,{grant:{provider:'openai-codex',model:'gpt-6.1-sol'},thinking:'medium'});
  const backup=p.config+'.before-model-1';writeFileSync(backup,readFileSync(p.config));
  const result=await runMainSwitch(p.path,'openai','remote',p.log,{choice:{model:'gpt-6.2-sol',effort:'high'},manage:async()=>({state:'offline'}),
    switchRoute:async(path,profile,route,options)=>{assert.deepEqual(options.choice,{model:'gpt-6.2-sol',effort:'high'});
      write(p.config,{grant:{provider:'openai-codex',model:'gpt-6.2-sol'},thinking:'high'});return {restore:[{from:backup,to:p.config}]};},
    qwen:async()=>{},start:async profile=>{started.push(read(profile.config).grant.model);if(started.length===1)throw Error('no');}});
  assert.deepEqual(result,{state:'restored'});assert.deepEqual(started,['gpt-6.2-sol','gpt-6.1-sol']);
});

test('POST /api/main-route accepts OpenRouter vendor/model ids and rejects path traversal',async t=>{
  const calls=[];
  const code='a'.repeat(43);
  const web=await serveMainWeb({service:{inbox:{}},workId:'w1',conversationId:'c1',accessCode:code,accessMode:'private-network',port:0,
    mainRoutes:{status:async()=>[],last:()=>null,change:async(route,choice)=>{calls.push({route,choice});return {ok:true,switching:route};}}});
  t.after(()=>web.close());
  const s=await fetch(web.origin+'/api/session',{headers:{Origin:web.origin}});
  const cookie=s.headers.get('set-cookie').split(';')[0];const {csrf}=await s.json();
  const post=body=>fetch(web.origin+'/api/main-route',{method:'POST',headers:{Origin:web.origin,Cookie:cookie,'X-Mira-CSRF':csrf,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const ok1=await post({route:'openrouter',model:'anthropic/claude-sonnet-4',effort:'medium'});
  assert.equal(ok1.status,200);
  const ok2=await post({route:'openrouter',model:'~deepseek/deepseek_r1:free',effort:'off'});
  assert.equal(ok2.status,200);
  assert.deepEqual(calls,[{route:'openrouter',choice:{model:'anthropic/claude-sonnet-4',effort:'medium'}},
    {route:'openrouter',choice:{model:'~deepseek/deepseek_r1:free',effort:'off'}}]);
  const bad=await post({route:'openrouter',model:'../etc/passwd',effort:'off'});
  assert.equal(bad.status,400);
});

test('POST /api/reserve validates bounds and updates reservePercent live',async t=>{
  let saved=20;
  const code='a'.repeat(43);
  const web=await serveMainWeb({service:{inbox:{}},workId:'w1',conversationId:'c1',accessCode:code,accessMode:'private-network',port:0,
    reservePercent:saved,setReservePercent:async p=>{saved=p;return p;}});
  t.after(()=>web.close());
  const s=await fetch(web.origin+'/api/session',{headers:{Origin:web.origin}});
  const cookie=s.headers.get('set-cookie').split(';')[0];const {csrf}=await s.json();
  const post=body=>fetch(web.origin+'/api/reserve',{method:'POST',headers:{Origin:web.origin,Cookie:cookie,'X-Mira-CSRF':csrf,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const ok=await post({reservePercent:10});assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{reservePercent:10});assert.equal(saved,10);
  assert.equal((await post({reservePercent:100})).status,400);
  assert.equal((await post({reservePercent:-5})).status,400);
  assert.equal((await post({reservePercent:12.5})).status,400);
});
