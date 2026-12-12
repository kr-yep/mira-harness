import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runBrowserApp} from './browser-app-loader.mjs';
class Element{
 children=[];attributes={};dataset={};style={};listeners={};value='';hidden=false;checked=false;text='';scrollHeight=0;scrollTop=0;clientHeight=0;
 classList={add(){},remove(){}};
 set textContent(v){this.text=String(v);this.children=[];}get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}
 set innerHTML(_){throw Error('Unsafe HTML rendering');}append(...v){this.children.push(...v);}replaceChildren(...v){this.text='';this.children=v;}
 setAttribute(k,v){this.attributes[k]=v;}addEventListener(k,v){this.listeners[k]=v;}focus(){this.ownerDocument.activeElement=this;}contains(e){return this===e||this.children.some(c=>c.contains?.(e));}querySelectorAll(){const found=[];const visit=n=>{for(const c of n.children){if(c.dataset?.focusKey)found.push(c);visit(c);}};visit(this);return found;}
}
const base=()=>({observedAt:Date.now(),main:{provider:'openai-codex',model:'gpt-6-astra',thinking:'high',counted:3,maxCalls:10,remainingCalls:7,expired:false,unresolved:0,accountQuota:'not-observed'},
 workers:{agy:{remainingCalls:2,expired:false,models:{'gemini-3.8-flash-low':'gemini'},pools:{gemini:{held:0,needsReconciliation:false,quotaExhausted:false,rateLimited:false}}},pi:null},
 openRouter:{connected:false,ledgerConfigured:false,spentUsd:null,monthlyLimitUsd:50,accountUsageObserved:false}});
function storage(){
 const values=new Map();
 return {getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,String(value)),removeItem:key=>values.delete(key)};
}
async function client(resources,extra={},responses={},confirm=()=>false){
 const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
 assert.ok(elements.has('resource-status'),'Provide an accessible resource-status region inside work details');
 const calls=[],ticks=[],localStorage=storage();
 const state={workId:'resource-test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,resources,...extra};
 const sandbox={document:{getElementById:id=>elements.get(id),createElement:()=>new Element()},URLSearchParams,console,crypto:{randomUUID:()=>Math.random().toString()},
 EventSource:class{addEventListener(){}close(){}},setInterval(fn){ticks.push(fn);},localStorage,sessionStorage:storage(),confirm,
 fetch:async(path,options)=>{calls.push({path,method:options.method,body:options.body});const route=path.split('?')[0];const value=path==='/api/session'?{csrf:'test'}:path.startsWith('/api/state')?state:path==='/api/logout'||route==='/api/reconcile'?{}:responses[route]??{error:'not-configured'};
 return {ok:!value.error,status:value.error?404:200,json:async()=>value};}};
 sandbox.document.createElement=()=>{const e=new Element();e.ownerDocument=sandbox.document;return e;};for(const e of elements.values())e.ownerDocument=sandbox.document;
 await runBrowserApp(sandbox);
 return {elements,calls,ticks,state,localStorage,text:()=>elements.get('resource-status').textContent};
}
test('Enter submits, Shift+Enter preserves newline, and IME confirmation or held keys never resend',async()=>{
 const f=await client(base());let submitted=0;
 f.elements.get('composer').requestSubmit=()=>submitted++;
 const key=extra=>{let prevented=false;f.elements.get('message').listeners.keydown({key:'Enter',preventDefault(){prevented=true;},...extra});return prevented;};
 assert.equal(key({}),true);assert.equal(submitted,1);
 for(const extra of [{shiftKey:true},{isComposing:true},{keyCode:229},{altKey:true},{key:'a'}])assert.equal(key(extra),false);
 assert.equal(submitted,1);assert.equal(key({repeat:true}),true);assert.equal(submitted,1);
 assert.equal(key({ctrlKey:true}),true);assert.equal(key({metaKey:true}),true);assert.equal(submitted,3);
 assert.match(f.elements.get('draft-state').textContent,/Enter 送出，Shift \+ Enter 換行/);
});
test('composer explains Main admission holds without treating worker limits as a Main outage',async()=>{
 const r=base();r.main.expired=true;r.main.unresolved=1;r.main.remainingCalls=0;
 const f=await client(r),status=f.elements.get('execution-status');
 assert.equal(status.hidden,false);assert.match(status.textContent,/使用期限已到/);assert.match(status.textContent,/不確定模型有沒有收到/);
 assert.equal(f.elements.get('progress').textContent,'請先處理使用上的限制');
 assert.match(status.textContent,/你仍可查看紀錄或先寫草稿/);assert.doesNotMatch(status.textContent,/次數已用完/);
 assert.ok(f.calls.every(c=>c.method==='GET'));
 // A reply in progress holds its own call open; that is not an interrupted call (seen live 2026-12-05).
 const busy=base();busy.main.unresolved=1;
 const inFlight=(await client(busy,{running:1})).elements.get('execution-status');
 assert.equal(inFlight.hidden,true,'no false "call broke midway" while Mira is replying');
 assert.match((await client(busy,{running:0})).elements.get('execution-status').textContent,/不確定模型有沒有收到/);
 const daily=base();daily.main.remainingCalls=0;daily.main.window='utc-day';
 assert.match((await client(daily)).elements.get('execution-status').textContent,/今天的可用次數已用完/);
 daily.main.clockRegressed=true;
 const clock=(await client(daily)).elements.get('execution-status');assert.match(clock.textContent,/確認電腦時間/);assert.doesNotMatch(clock.textContent,/今天/);
 const worker=base();worker.workers.agy.remainingCalls=0;worker.workers.agy.expired=true;
 assert.equal((await client(worker)).elements.get('execution-status').hidden,true);
 const unknown=base();unknown.main.remainingCalls=null;
 assert.equal((await client(unknown)).elements.get('execution-status').hidden,true);
 assert.equal((await client(undefined)).elements.get('execution-status').hidden,true);
});

test('stopped paused work explains resume first and distinguishes host totals from this work',async()=>{
 const f=await client(base(),{paused:true,active:{requestId:'stopped',stopped:{reason:'not-sent',nextAction:'follow-up'}},
   calls:[{state:'completed'},{state:'not-started'}],workers:[{id:'worker',state:'completed'}]});
 assert.match(f.elements.get('execution-status').textContent,/先按「繼續工作」解除暫停/);
 assert.equal(f.elements.get('resume').hidden,false);
 assert.doesNotMatch(f.elements.get('runtime-info').textContent,/累計呼叫/);
 assert.ok(f.calls.every(call=>call.method==='GET'));
});

test('composer admission notice clears after a fresh state and on logout',async()=>{
 const r=base();r.main.expired=true;
 const f=await client(r),status=f.elements.get('execution-status');assert.equal(status.hidden,false);
 f.state.resources=base();for(const tick of f.ticks)await tick();
 await new Promise(resolve=>setImmediate(resolve));assert.equal(status.hidden,true);assert.equal(status.textContent,'');
 f.state.resources=r;for(const tick of f.ticks)await tick();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(status.hidden,false);await f.elements.get('logout').onclick();assert.equal(status.hidden,true);assert.equal(status.textContent,'');
});
test('untrusted identifiers stay text; logout removes resource data',async()=>{
 const r=base();r.main.model='<img src=x onerror=alert(1)>';
 const f=await client(r);assert.ok(f.text().includes(r.main.model));await f.elements.get('logout').onclick();assert.equal(f.text(),'');
});
test('older hosts without resources show unavailable data rather than throw or invent counters',async()=>{
 const f=await client(undefined);assert.match(f.text(),/讀不到主模型/);assert.ok(!f.text().includes('gpt-6-astra'));
});

test('monthly pressure notifies the user without presenting an unrelated Main outage',async()=>{
 const r=base();r.openRouter.pressure={state:'near-limit'};const f=await client(r);
 assert.equal(f.elements.get('execution-status').hidden,false);assert.match(f.elements.get('execution-status').textContent,/含尚未結算的預留/);
 assert.doesNotMatch(f.elements.get('execution-status').textContent,/無法開始新的模型呼叫/);
 r.openRouter.pressure.state='normal';for(const tick of f.ticks)await tick();await new Promise(setImmediate);
 assert.equal(f.elements.get('execution-status').hidden,true);
});
test('main view shows active children and explains paused queued messages without resubmission',async()=>{
 const f=await client(base(),{running:1,workers:[{id:'child',state:'running'},{id:'old',state:'completed'},{id:'timed-out',state:'unconfirmed',reason:'timeout'}]});
 assert.match(f.elements.get('progress').textContent,/1 個幫手 AI 執行中/);
 assert.match(f.elements.get('progress').textContent,/1 個幫手 AI 的結果待確認（含逾時）/);
 assert.doesNotMatch(f.text(),/計次單位是模型請求/);
 const paused=await client(base(),{paused:true,inputs:[{id:'q',sequence:1,state:'queued',message:'test'}]});
 assert.match(paused.elements.get('messages').textContent,/對話已暫停，等待繼續/);
 assert.match(paused.elements.get('messages').textContent,/不必重送/);
 paused.state.paused=false;for(const tick of paused.ticks)await tick();await new Promise(setImmediate);
 assert.doesNotMatch(paused.elements.get('messages').textContent,/對話已暫停/);
 assert.match(paused.elements.get('messages').textContent,/排隊中/);
});


// The panel after the 2026-12-02 cleanup (owner: 「這那麼多那麼雜 看了不舒服」): main model, quota bars, usage, and
// what needs the owner. Everything else that used to be listed stays out.
const iso=ms=>new Date(ms).toISOString();
function quota(now=Date.now()){
 return {state:'settled',refreshAllowedInMs:0,routes:{
  openai:{state:'observed',stale:false,observedAt:iso(now),windows:[{id:'primary',usedPercent:30,resetsAt:iso(now+3*3600000)},{id:'secondary',usedPercent:55,resetsAt:iso(now+4*86400000)}]},
  claudeCli:{state:'unavailable',attemptedAt:iso(now),lastKnown:{state:'observed',stale:true,observedAt:iso(now-5*3600000),windows:[{id:'five_hour',remainingPercent:90,resetsAt:null},{id:'seven_day',remainingPercent:12,resetsAt:iso(now+2*86400000)}]}},
  agy:{state:'observed',stale:false,observedAt:iso(now),windows:[{id:'g',group:'Gemini Models',remainingPercent:100,disabled:true},{id:'w',remainingPercent:70,resetsAt:iso(now+6*86400000)}]},
  openrouter:{state:'observed',observedAt:iso(now),windows:[],credits:{usageMonthlyUsd:1.25,keyLimitRemainingUsd:48.75}},
  googleAIStudio:{state:'unconfigured'}}};
}
const node=(root,match)=>{const visit=n=>{if(match(n))return n;for(const c of n.children??[]){const found=visit(c);if(found)return found;}};return visit(root);};

test('the panel shows the main model, one bar per vendor, the usage split, and nothing else',async()=>{
 const r=base();r.providerUsage=quota();
 r.openRouter={monthlyLimitUsd:50};
 r.workUsage={requestCount:3,tokenUsage:{total:{knownTotal:130000}},groups:[
  {route:'local-openai',model:'Cyber-Frost-35B',tokenUsage:{total:{knownTotal:100000}}},{route:'claude-cli',model:'claude-opus-5-5',tokenUsage:{total:{knownTotal:30000}}}]};
 const f=await client(r,{reservePercent:25}),text=f.text();
 assert.match(text,/主模型OpenAI（gpt-6-astra）/);
 assert.match(text,/OpenAI剩 45%，4 天後重置/,'the tightest window decides');
 assert.match(text,/Claude剩 12%，2 天後重置/);assert.match(text,/5 小時前的資料/);
 assert.match(text,/Gemini剩 70%/);assert.doesNotMatch(text,/剩 0%|剩 100%/,'a disabled window is ignored');
 assert.doesNotMatch(text,/Antigravity 3P/);
 assert.match(text,/保留給你的 25%/);
 assert.match(text,/OpenRouter本月已用 \$1\.25 \/ \$50/);
 assert.match(text,/本機 10 萬 tokens/);assert.match(text,/雲端 3.0 萬 tokens/);
 for(const gone of ['資源池','使用期限','剩餘可用次數','agy ·','幫手 AI 身分','審查紀錄','子工作進度','推理強度','US$','需要你處理的事','Google AI Studio'])
  assert.ok(!text.includes(gone),gone);
 const fill=node(f.elements.get('resource-status'),n=>n.className==='quota-fill over');
 assert.ok(fill,'a vendor past the reserve line is drawn as over');
 assert.ok(f.calls.every(call=>call.method==='GET'));
});
test('Antigravity third-party quota has its own bar alongside Gemini',async()=>{
 const r=base();r.providerUsage=quota();
 r.providerUsage.routes.agyThirdParty={state:'observed',observedAt:iso(Date.now()),windows:[{id:'3p-weekly',remainingPercent:25}]};
 const text=(await client(r)).text();
 assert.match(text,/Gemini剩 70%/);
 assert.match(text,/Antigravity 3P剩 25%/);
});
test('an unanswered call offers 「當作沒完成，繼續」, sends only its id, and never resends anything',async()=>{
 const f=await client(base(),{recoveryCalls:[{id:'main-call:27:request:1:0',state:'unconfirmed',category:'result-unknown'},{id:'old',state:'not-started',category:'not-sent'}]});
 assert.match(f.text(),/需要你處理的事/);assert.match(f.text(),/不會自己重送/);assert.ok(!f.text().includes('main-call:27'),'ids are not shown');
 const control=node(f.elements.get('resource-status'),n=>n.text==='當作沒完成，繼續');
 await control.onclick();await new Promise(setImmediate);
 const posts=f.calls.filter(call=>call.method==='POST');
 assert.deepEqual(posts.map(call=>[call.path.split('?')[0],JSON.parse(call.body)]),[['/api/reconcile',{callId:'main-call:27:request:1:0'}]]);
 assert.match(f.elements.get('notice').textContent,/沒有重送任何東西/);
});
test('opening the panel refreshes quota older than 30 minutes; fresh quota is left alone',async()=>{
 const stale=base();stale.providerUsage=quota(Date.now()-2*3600000);
 const f=await client(stale),details=f.elements.get('work-details');details.open=true;details.listeners.toggle();await new Promise(setImmediate);
 assert.equal(f.calls.filter(call=>call.path.startsWith('/api/provider-usage/refresh')).length,1);
 const fresh=base();fresh.providerUsage=quota();
 const g=await client(fresh),again=g.elements.get('work-details');again.open=true;again.listeners.toggle();await new Promise(setImmediate);
 assert.equal(g.calls.filter(call=>call.path.startsWith('/api/provider-usage/refresh')).length,0);
});
test('the runtime line no longer counts calls or reports sleep prevention',async()=>{
 const f=await client(base(),{calls:[{state:'completed'}],workers:[{id:'w',state:'completed'}],power:{mode:'service',state:'requested'},localModel:'stopped'});
 const info=f.elements.get('runtime-info').textContent;
 assert.doesNotMatch(info,/累計呼叫|防休眠/);assert.match(info,/顯示卡已經讓出來/);
});
test('the main selector appears only when the host offers routes, and greys out the ones it cannot use',async()=>{
 const without=await client(base());assert.equal(without.elements.get('main-route').hidden,true);
 assert.ok(!without.calls.some(call=>call.path.startsWith('/api/main-routes')));
 const f=await client(base(),{mainRoutesEnabled:true},{'/api/main-routes':{items:[
  {id:'openai',label:'OpenAI',state:'current',reason:'目前使用中。'},{id:'claude',label:'Claude',state:'available',reason:'額度還夠。'},
  {id:'agy',label:'Gemini',state:'blocked',reason:'每週額度已用 85%，碰到保留給你的 20%。'}],last:null}});
 await new Promise(setImmediate);
 const select=f.elements.get('main-route-select');assert.equal(f.elements.get('main-route').hidden,false);
 assert.deepEqual(select.children.map(o=>[o.value,o.textContent,o.disabled,o.selected]),
  [['openai','OpenAI',false,true],['claude','Claude',false,false],['agy','Gemini（不能用）',true,false]]);
 assert.match(select.title,/Gemini：每週額度已用 85%/);
});
test('a stuck-turn Main switch records pending state only when the host accepts it',async()=>{
 const r=base();r.main.provider='local-openai';
 const state={mainRoutesEnabled:true,inputs:[{id:'q',sequence:1,state:'blocked',message:'test',outcome:{message:'卡住'}}]};
 const routes={items:[{id:'local',label:'本機',state:'current'},{id:'claude',label:'Claude',state:'available'}]};
 for(const result of [{ok:false,reason:'額度不足'}, {}, {ok:true}]){
  const f=await client(r,state,{'/api/main-routes':routes,'/api/main-route':result},()=>true);
  await new Promise(setImmediate);
  const messages=f.elements.get('messages');
  node(messages,n=>n.text==='本機卡關 → 升級處理…').onclick();
  await node(messages,n=>n.text==='切換主模型到 Claude').onclick();
  const posts=f.calls.filter(call=>call.method==='POST');
  assert.deepEqual(posts.map(call=>[call.path,JSON.parse(call.body)]),[['/api/main-route',{route:'claude'}]]);
  const pending=JSON.parse(f.localStorage.getItem('mira-main-switch'));
  const notice=f.elements.get('notice').textContent;
  if(result.ok){
   assert.deepEqual(pending,{route:'claude',label:'Claude',at:pending.at});
   assert.ok(Number.isFinite(pending.at));
   assert.match(notice,/正在切換到 Claude，Mira 重新啟動中，頁面會自己接回來。/);
  }else{
   assert.equal(pending,null);
   assert.equal(notice,'沒有切換：'+(result.reason??'原因不明'));
  }
 }
});
test('a helper call whose result never came back uses the same button, without showing its id',async()=>{
 const f=await client(base(),{workers:[{id:'agy-cd1d9a7277',state:'unconfirmed',category:'result-unknown'},{id:'old',state:'rate-limited',category:'rate-limited'}]});
 assert.match(f.text(),/需要你處理的事/);assert.ok(!f.text().includes('agy-cd1d9a7277'));assert.ok(!f.text().includes('限速'),'past limits are history');
 const control=node(f.elements.get('resource-status'),n=>n.text==='當作沒完成，繼續');await control.onclick();await new Promise(setImmediate);
 assert.deepEqual(f.calls.filter(call=>call.method==='POST').map(call=>JSON.parse(call.body)),[{callId:'agy-cd1d9a7277',target:'worker'}]);
});
test('when reserveEditable is enabled, adjusting the sidebar slider updates the reserve via POST /api/reserve',async()=>{
 const r=base();r.providerUsage=quota();
 const f=await client(r,{reservePercent:20,reserveEditable:true},{'/api/reserve':{reservePercent:30}});
 const slider=node(f.elements.get('resource-status'),n=>n.type==='range');
 assert.ok(slider,'sidebar reserve slider should render');assert.equal(slider.value,'20');
 slider.value='30';slider.oninput();assert.match(f.text(),/保留給你的 30%/);
 await slider.onchange();await new Promise(setImmediate);
 const posts=f.calls.filter(c=>c.method==='POST'&&c.path.startsWith('/api/reserve'));
 assert.deepEqual(posts.map(c=>JSON.parse(c.body)),[{reservePercent:30}]);
});
test('slash command /plan expands to a structured plan directive on submit',async()=>{
 const r=base();
 const f=await client(r,{},{});
 f.elements.get('message').value='/plan 重構登入模組';
 await f.elements.get('composer').listeners.submit({preventDefault(){}});
 await new Promise(setImmediate);
 const sent=f.calls.filter(c=>c.method==='POST'&&c.path.startsWith('/api/messages'));
 assert.equal(sent.length,1);
 assert.match(JSON.parse(sent[0].body).message,/計畫模式.*重構登入模組/s);
});
test('provider-usage-refresh shows cooldown reason when disabled and resets when allowed',async()=>{
 const r1=base();r1.providerUsage={...quota(),refreshAllowedInMs:45000};
 const f1=await client(r1);
 const btn1=f1.elements.get('provider-usage-refresh');
 assert.equal(btn1.disabled,true);
 assert.equal(btn1.textContent,'更新額度（45 秒後可再查）');
 const r2=base();r2.providerUsage={...quota(),refreshAllowedInMs:90000};
 const f2=await client(r2);
 assert.equal(f2.elements.get('provider-usage-refresh').textContent,'更新額度（2 分鐘後可再查）');
 const r3=base();r3.providerUsage={...quota(),refreshAllowedInMs:0};
 const f3=await client(r3);
 const btn3=f3.elements.get('provider-usage-refresh');
 assert.equal(btn3.disabled,false);
 assert.equal(btn3.textContent,'更新額度');
});

test('workUsage separates KV cache hits from new computed tokens while preserving legacy cache-free sums',async()=>{
 const r=base();
 r.workUsage={
  requestCount:206,
  groups:[
   {route:'main',model:'local-main',requestCount:202,tokenUsage:{
    input:{knownTotal:2475478},output:{knownTotal:62948},cacheRead:{knownTotal:17710029},total:{knownTotal:20248455}
   }},
   {route:'claude-discuss',model:'claude-sonnet-5-5:medium',requestCount:4,tokenUsage:{
    input:{knownTotal:8},output:{knownTotal:759},cacheRead:{knownTotal:0},total:{knownTotal:5492}
   }}
  ]
 };
 const f=await client(r),text=f.text();
 assert.match(text,/本機 254 萬 tokens/);
 assert.match(text,/雲端 5492 tokens/);
 assert.match(text,/快取重用：本機 1771 萬 tokens（含快取累計 2025 萬，共 202 次呼叫）/);
});

test('live-attention banner surfaces inline recovery button above the composer and clears when settled',async()=>{
 const f=await client(base(),{recoveryCalls:[{id:'main-call:99:request:1:0',state:'unconfirmed',category:'result-unknown'}]});
 const banner=f.elements.get('live-attention');
 assert.equal(banner.hidden,false);
 assert.match(banner.textContent,/上一輪有呼叫中途斷掉/);
 const control=node(banner,n=>n.text==='當作沒完成，繼續');
 assert.ok(control,'inline banner should provide one-click reconcile button');
 await control.onclick();await new Promise(setImmediate);
 const posts=f.calls.filter(call=>call.method==='POST');
 assert.deepEqual(posts.map(call=>[call.path.split('?')[0],JSON.parse(call.body)]),[['/api/reconcile',{callId:'main-call:99:request:1:0'}]]);
 f.state.recoveryCalls=[];for(const tick of f.ticks)await tick();await new Promise(setImmediate);
 assert.equal(banner.hidden,true);
 assert.equal(banner.textContent,'');
});

test('cross-conversation holds show pool names, never display IDs, and post one worker decision per hold',async()=>{
 const hold={id:'prior-hold-private-id',state:'running',pool:'claude',category:'result-unknown',crossConversation:true};
 const second={...hold,id:'second-private-id',state:'unconfirmed',pool:'gemini'};
 const f=await client(base(),{poolRecoveryWorkers:[hold,hold,second]});
 const banner=f.elements.get('live-attention');
 assert.equal(banner.hidden,false);
 for(const text of [banner.textContent,f.text()]){
  assert.match(text,/其他對話.*鎖住了幫手 AI 通道（claude、gemini）/);
  assert.match(text,/Mira 不會重送任何呼叫/);
  assert.doesNotMatch(text,/prior-hold-private-id|second-private-id/);
 }
 assert.match(f.elements.get('progress').textContent,/2 個幫手 AI 通道待解鎖（其他對話）/);
 const control=node(banner,n=>n.text==='當作沒完成，繼續');
 await control.onclick();
 assert.deepEqual(f.calls.filter(call=>call.method==='POST').map(call=>[call.path.split('?')[0],JSON.parse(call.body)]),
  [['/api/reconcile',{callId:hold.id,target:'worker'}],['/api/reconcile',{callId:second.id,target:'worker'}]]);
});
