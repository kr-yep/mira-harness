import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runBrowserApp,supportMessageNodeMoves} from './browser-app-loader.mjs';

// A DOM contract double tests asynchronous data ownership, not layout or browser behavior.
class Element {
  children=[];attributes={};dataset={};listeners={};value='';hidden=false;checked=false;text='';scrollHeight=0;scrollTop=0;clientHeight=0;
  style={setProperty(name,value){this[name]=value;},removeProperty(name){delete this[name];}};focusables=[];
  classList={add(){},remove(){}};
  set textContent(value){this.text=String(value);this.children=[];}
  get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
  set innerHTML(_){throw Error('Unsafe HTML rendering');}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.text='';this.children=children;}
  setAttribute(name,value){this.attributes[name]=value;}
  removeAttribute(name){delete this.attributes[name];}
  getClientRects(){return this.hidden?[]:[{}];}
  closest(){return this.hidden?this:null;}
  querySelector(selector){return this.children.find(child=>'.'+child.className===selector)??null;}
  querySelectorAll(selector){if(selector==='[data-focus-key]'){const found=[];const visit=n=>{for(const c of n.children){if(c.dataset?.focusKey)found.push(c);visit(c);}};visit(this);return found;}return this.focusables;}
  contains(element){return this===element||this.focusables.includes(element)||this.children.some(child=>child.contains?.(element));}
  addEventListener(name,callback){this.listeners[name]=callback;}
  focus(){this.focused=true;if(this.ownerDocument)this.ownerDocument.activeElement=this;}
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;return {promise:new Promise(done=>resolve=done),resolve:value=>resolve(value)};};
const page=(title='one')=>({enabled:true,view:'hash',total:1,offset:0,nextOffset:null,
  items:[{id:title,title,version:1,status:'active',kind:'fact',conditions:'test',topics:[]}]});
const record={id:'one',title:'one',version:1,status:'active',kind:'fact',scope:'user:test',statement:'current-body',conditions:'test',topics:[],
  origin:'user-statement',verification:'reported',dataClass:'private',capturedAt:1,reason:'test',source:{ref:'input:test',quote:'source-body'}};
const detail={current:record,history:{total:1,offset:0,nextOffset:null,items:[{version:1,status:'active',capturedAt:1,reason:'test'}]}};
async function client(route,stateOverride,initialSession=new Map(),boot={}){
  const elements=new Map([...readFileSync(new URL('../web/index.html',import.meta.url),'utf8').matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)].map(([tag,id])=>{const element=new Element();element.hidden=/\bhidden\b/.test(tag);return [id,element];}));
  const requests=[],streams=[],ticks=[],state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0};
  const saved=boot.saved??new Map(),sessionSaved=initialSession,storage=map=>({getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,value),removeItem:key=>map.delete(key)});
  const location={hash:boot.hash??'',pathname:'/',search:'?view=chat'},replacements=[];
  const sandbox={document:{documentElement:{dataset:{accessMode:boot.accessMode??'paired'}},getElementById:id=>elements.get(id),createElement:()=>new Element()},URLSearchParams,console,crypto:{randomUUID:()=>String(Math.random())},
    EventSource:class{listeners={};constructor(path){this.path=path;streams.push(this);}addEventListener(name,callback){this.listeners[name]=callback;}close(){this.closed=true;}emit(update){this.listeners.update({data:JSON.stringify(update)});}},setInterval(fn){ticks.push(fn);},localStorage:{getItem(){return null;},removeItem(){},setItem(){}},confirm:()=>false,
    location,history:{state:{view:'chat'},replaceState(state,title,url){replacements.push({state,title,url});location.hash='';}},
    fetch:async(path,options)=>{boot.onFetch?.({path,options,location,elements,replacements});requests.push({path,method:options.method,body:options.body,credentials:options.credentials,headers:options.headers});
      const value=path==='/api/session'?(boot.session?await boot.session():{csrf:'test'}):path.startsWith('/api/state')?(stateOverride?await stateOverride(path):state):await route(path,options);
      return {ok:!value?.error,status:value?.error?(value.httpStatus??401):200,json:async()=>value};}};
  sandbox.document.createElement=tag=>{const e=new Element();e.ownerDocument=sandbox.document;boot.onCreateElement?.(tag,e);return e;};
  sandbox.navigator={clipboard:{writeText:boot.copy??(async()=>{})}};
  sandbox.localStorage=storage(saved);sandbox.sessionStorage=storage(sessionSaved);if(boot.Date)sandbox.Date=boot.Date;
  if(boot.setTimeout)sandbox.setTimeout=boot.setTimeout;if(boot.clearTimeout)sandbox.clearTimeout=boot.clearTimeout;
  let browser;
  if(boot.presentation){
    const narrow={matches:boot.presentation.mobile??true,listeners:{},addEventListener(name,fn){this.listeners[name]=fn;}};
    const document=sandbox.document;document.listeners={};document.addEventListener=(name,fn)=>{document.listeners[name]=fn;};
    document.documentElement.style=new Element().style;
    for(const element of elements.values())element.ownerDocument=document;
    elements.get('sidebar').focusables=['navigation-close','chat-tab','memory-tab','topics-tab','new-chat','conversation-query'].map(id=>elements.get(id));
    const window={innerHeight:844,listeners:{},matchMedia:()=>narrow,addEventListener(name,fn){this.listeners[name]=fn;}};
    sandbox.window=window;browser={window,narrow,document};
  }
  await runBrowserApp(sandbox);
  return {$:id=>elements.get(id),requests,saved,sessionSaved,streams,ticks,location,replacements,browser};
}
const find=(element,text)=>{if(element.textContent===text&&element.onclick)return element;for(const child of element.children){const found=find(child,text);if(found)return found;}};

test('the composer shows and clears the context capacity banner on connect and refresh',async()=>{
 const counts={inputTokens:1200,hardInputCap:100000,percent:1,archivedOutputs:0,omittedTurns:0};
 const state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,contextStatus:{...counts,level:'ok'}};
 let reads=0,initialBanner;
 const c=await client(()=>[],()=>state,new Map(),{onFetch({path,elements}){
  if(path==='/api/state'&&++reads===2)initialBanner=elements.get('context-status').textContent;
 }});
 const banner=c.$('context-status');
 assert.equal(initialBanner,'對話容量寬裕（1%，1.2K / 100K）');
 assert.equal(banner.hidden,false);
 assert.equal(banner.className,'context-status context-status-ok');
 const cases=[
  [{...counts,level:'compact',inputTokens:2000,percent:2,archivedOutputs:2},'對話容量 2%（2K / 100K）· 已自動收合 2 筆舊工具輸出，需要時會自動查回'],
  [{...counts,level:'compact',inputTokens:900,percent:1},'對話容量 1%（900 / 100K）· 已自動精簡較舊的工具輸出，對話仍連貫'],
  [{level:'compact',archivedOutputs:3},'已自動收合 3 筆舊工具輸出以節省容量'],
  [{...counts,level:'high',inputTokens:75000,percent:75},'對話容量偏高（75%，75K / 100K）— 接近上限，建議準備另開新對話或調高本機上限'],
  [{...counts,level:'high',omittedTurns:2},'對話容量偏高（1%，1.2K / 100K，已暫時移出最早 2 輪進歷史索引）— 建議另開新對話，或調高本機上限'],
  [{level:'high',omittedTurns:2},'對話容量偏高（已暫時移出最早 2 輪進歷史索引）— 建議另開新對話，或調高本機上限'],
  [{...counts,level:'full',inputTokens:97200,percent:97},'對話容量已滿（97%，97K / 100K）— 請精簡訊息、另開新對話，或調高本機上限／切換雲端模型'],
  [{level:'full'},'對話容量已滿— 請精簡訊息、另開新對話，或調高本機上限／切換雲端模型'],
 ];
 for(const [info,message] of cases){
  state.contextStatus=info;c.ticks[0]();await settle();
  assert.equal(banner.hidden,false);
  assert.equal(banner.className,'context-status context-status-'+info.level);
  assert.equal(banner.textContent,message);
 }
 delete state.contextStatus;c.ticks[0]();await settle();
 assert.equal(banner.hidden,true);
 assert.equal(banner.textContent,'');
});

test('approval cards explain risk and recommendation in plain text and keep the owner in control',async()=>{
 const state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,pendingApprovals:[
  {id:'command',title:'允許執行指令？',risk:'high',recommendation:'deny',explanation:'會移除 <example>。\n請先確認。',judgeSource:'雲端判斷官（openai / gpt-test）',detail:'rm <example>'},
  {id:'write',title:'允許寫入？',risk:'medium',recommendation:'allow',explanation:'會建立檔案。',judgeSource:'規則說明',detail:'notes.txt',scopeKey:'file'},
  {id:'legacy',title:'允許網域？',detail:'example.org'},
 ]};
 const c=await client(path=>path==='/api/approvals'?{pendingApprovals:[]}:[],()=>state);
 const approvals=c.$('live-approvals');
 const [command,write,legacy]=approvals.children;
 const [head,explanation,source,detail,actions]=command.children;
 assert.deepEqual(head.children.map(child=>child.textContent),['L2 權限確認','高風險','建議拒絕','允許執行指令？']);
 assert.equal(head.children[1].className,'approval-risk approval-risk-high');
 assert.equal(head.children[2].className,'approval-rec approval-rec-deny');
 assert.equal(explanation.className,'approval-explanation');
 assert.equal(explanation.textContent,'會移除 <example>。\n請先確認。');
 assert.equal(source.className,'approval-source subtle');
 assert.equal(source.textContent,'雲端判斷官（openai / gpt-test）');
 assert.equal(detail.className,'approval-detail');
 assert.equal(detail.textContent,'rm <example>');
 const [allow,deny]=actions.children;
 assert.equal(allow.className,'quiet');
 assert.equal(deny.className,'approval-deny-primary');
 assert.equal(write.children[0].children[1].textContent,'中風險');
 assert.equal(write.children[0].children[2].textContent,'建議允許');
 assert.deepEqual(write.children.at(-1).children.map(button=>button.className),['approval-allow','quiet','quiet approval-deny']);
 assert.equal(legacy.children.length,3);
 assert.equal(legacy.children[0].children.length,2);
 assert.equal(legacy.children.at(-1).children[0].className,'approval-allow');
 await deny.listeners.click();
 assert.deepEqual(JSON.parse(c.requests.find(request=>request.path==='/api/approvals').body),{id:'command',decision:'deny'});
 assert.equal(approvals.hidden,true);
});

test('branch create response loss retries the same intent and preserves the source draft',async()=>{
 const input={id:'original',sequence:1,conversationId:'active',clientRequestId:'old',binding:{workId:'test',revision:1},state:'answered',message:'保留來源與前文限制。',outcome:{message:'原回答'}};
 let creates=0;const intents=[];
 const c=await client((path,options)=>{
  if(path.startsWith('/api/conversations/branch-selection'))return {source:{title:'來源'},items:[{...input,revision:1}],nextAfter:null};
  if(path.startsWith('/api/conversations/branch')&&options.method==='POST'){creates++;intents.push(JSON.parse(options.body));if(creates===1)throw Error('response-lost');return {conversation:{id:'branch'}};}
  if(path.startsWith('/api/conversations/branch'))return {branch:path.includes('conversation=branch')?{draftText:'保留來源與前文限制。',activatedRequestId:null}:null};
  if(path.startsWith('/api/conversations'))return {items:[{id:'active',title:'來源'}],nextCursor:null};return {};
 },path=>({conversationId:path.includes('conversation=branch')?'branch':'active',workId:path.includes('conversation=branch')?'branch-work':'test',revision:1,inputs:path.includes('conversation=branch')?[]:[input],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 c.$('message').value='原對話未送草稿';
 await find(c.$('messages'),'從這裡另開一段').onclick();
 // Button handlers intentionally launch async previews; allow their reads to settle.
 await settle();await find(c.$('branch-panel'),'另開一段並建立草稿').onclick();
 assert.equal(creates,1);assert.match(c.$('error').textContent,/response-lost/);assert.equal(c.saved.get('mira-draft:test'),'原對話未送草稿');
 await find(c.$('branch-panel'),'重試取回同一段').onclick();
 assert.equal(creates,2);assert.deepEqual(intents[1],intents[0]);assert.equal(c.$('message').value,'保留來源與前文限制。');
 assert.equal(c.requests.filter(r=>r.path.startsWith('/api/messages')).length,0);
 assert.equal(c.sessionSaved.has('mira-branch-request:active'),false);
});

test('rerun response loss and reload retain the same request and explicit rerun identity',async()=>{
 const input={id:'original',sequence:1,conversationId:'active',clientRequestId:'old',binding:{workId:'test',revision:1},state:'answered',message:'重做原要求',outcome:{message:'原回答'}};
 let attempts=0;const bodies=[],saved=new Map();
 const route=(path,options)=>{
  if(path.startsWith('/api/conversations/input'))return {id:input.id,message:input.message,answer:'原回答',revision:1};
  if(path.startsWith('/api/conversations/branch'))return {branch:null};
  if(path.startsWith('/api/conversations'))return {items:[],nextCursor:null};
  if(path.startsWith('/api/messages')){const body=JSON.parse(options.body);bodies.push(body);if(++attempts===1)throw Error('response-lost');return {...input,...body,id:'rerun',state:'queued',sequence:2};}return {};
 };
 const state=()=>({conversationId:'active',workId:'test',revision:1,inputs:[input],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true});
 const c=await client(route,state,new Map(),{saved});
 await find(c.$('messages'),'重做這題…').onclick();await settle();
 await find(c.$('branch-panel'),'帶入草稿，先編輯再送出').onclick();assert.equal(c.$('send').textContent,'送出並重做這題');
 await c.$('composer').listeners.submit({preventDefault(){}});assert.equal(attempts,1);assert.equal(c.$('send').textContent,'重試保存');
 const reopened=await client(route,state,new Map(),{saved});assert.equal(reopened.$('send').textContent,'重試保存');
 await reopened.$('composer').listeners.submit({preventDefault(){}});
 assert.deepEqual(bodies[0],bodies[1]);assert.equal(bodies[1].rerunOf,'original');assert.equal(reopened.$('send').textContent,'送出');
 assert.equal(saved.has('mira-rerun:test'),false);assert.equal(saved.has('mira-pending:test'),false);
});

test('remote full-text search ignores an older response and pinning preserves the composer',async()=>{
 const held=deferred();let pinned=false;
 const c=await client((path,options)=>{
  if(path.startsWith('/api/conversations/pin')){pinned=JSON.parse(options.body).pinned;return {id:'active',title:'最新命中',pinned};}
  if(path.startsWith('/api/conversations')){const q=new URLSearchParams(path.split('?')[1]).get('q');if(q==='old')return held.promise;
   return {items:[{id:'active',title:q==='new'?'最新命中':'對話',pinned}],nextCursor:null};}return {};
 },()=>({conversationId:'active',workId:'test',title:'對話',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 c.$('message').value='保留草稿';c.$('conversation-query').value='old';c.$('conversation-query').listeners.input({});await new Promise(r=>setTimeout(r,280));
 c.$('conversation-query').value='new';c.$('conversation-query').listeners.input({});await new Promise(r=>setTimeout(r,280));
 held.resolve({items:[{id:'stale',title:'過期結果'}],nextCursor:null});await settle();assert.doesNotMatch(c.$('conversation-list').textContent,/過期結果/);
 await find(c.$('conversation-list'),'置頂對話').onclick();assert.equal(pinned,true);assert.match(c.$('conversation-list').textContent,/已置頂/);assert.equal(c.$('message').value,'保留草稿');
 await find(c.$('conversation-list'),'取消置頂').onclick();assert.equal(pinned,false);
 assert.equal(c.requests.filter(r=>r.method==='POST'&&!r.path.startsWith('/api/conversations/pin')).length,0);
});

test('search result opens older original text separately from the latest messages without submitting work',async()=>{
 const c=await client(path=>{
  if(path.startsWith('/api/conversations/input'))return {id:'old',revision:2,message:'舊原文 <script>',answer:'歷史回答'};
  if(path.startsWith('/api/conversations'))return {items:[{id:'active',title:'搜尋結果',match:{kind:'answer',text:'歷史回答',requestId:'old',revision:2}}],nextCursor:null};return {};
 },()=>({conversationId:'active',workId:'test',title:'搜尋結果',revision:9,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 await c.$('conversation-list').children[0].children[0].onclick();
 assert.equal(c.$('conversation-match').hidden,false);assert.match(c.$('conversation-match').textContent,/版本 2/);assert.match(c.$('conversation-match').textContent,/舊原文 <script>/);
 assert.equal(c.$('messages').children.length,0);assert.equal(c.requests.some(r=>r.method==='POST'),false);
 find(c.$('conversation-match'),'關閉原文').onclick();assert.equal(c.$('conversation-match').hidden,true);
});

test('source invalidation clears search snippets and an open historical card; cross-conversation polling also invalidates',async()=>{
 let version=0;const row={id:'active',title:'搜尋結果',match:{kind:'answer',text:'old-secret',requestId:'old',revision:1}};
 const c=await client(path=>{
  if(path.startsWith('/api/conversations/input'))return {id:'old',revision:1,message:'question',answer:'old-secret',sourceCursor:version};
  if(path.startsWith('/api/conversations'))return {items:version?[]:[structuredClone(row)],nextCursor:null,sourceCursor:version};return {};
 },()=>({conversationId:'active',workId:'test',title:'搜尋結果',revision:1,sourceCursor:version,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 await c.$('conversation-list').children[0].children[0].onclick();assert.match(c.$('conversation-match').textContent,/old-secret/);
 c.$('conversation-query').value='old-secret';version=1;
 c.streams.at(-1).emit({kind:'source-invalidated',data:{id:'old',sequence:1,message:'question',state:'blocked',outcome:{message:'source unavailable'}}});
 assert.equal(c.$('conversation-match').hidden,true);assert.doesNotMatch(c.$('conversation-list').textContent,/old-secret/);
 await new Promise(r=>setTimeout(r,300));assert.equal(c.$('conversation-list').children.length,0);
 // A change from a different conversation arrives through the global source cursor in state.
 c.$('conversation-match').hidden=false;c.$('conversation-match').textContent='stale view';version=2;c.ticks[0]();await settle();
 assert.equal(c.$('conversation-match').hidden,true);assert.equal(c.$('conversation-match').textContent,'');
 await new Promise(r=>setTimeout(r,300));assert.equal(c.requests.some(r=>r.method==='POST'),false);
});

test('mobile drawer isolates the stage, traps focus, closes with Escape and preserves draft',async()=>{
  const c=await client(()=>({}),undefined,new Map(),{presentation:{mobile:true}}),doc=c.browser.document;
  c.$('message').value='尚未送出的草稿';c.$('message').listeners.input();
  assert.equal(c.$('sidebar').inert,true);assert.equal(c.$('stage').inert,false);
  c.$('navigation-toggle').onclick();assert.equal(c.$('sidebar').inert,false);assert.equal(c.$('stage').inert,true);
  assert.equal(c.$('sidebar').attributes['aria-modal'],'true');assert.equal(doc.activeElement,c.$('navigation-close'));
  const key=(key,shiftKey=false)=>{const event={key,shiftKey,preventDefault(){this.prevented=true;}};doc.listeners.keydown(event);return event;};
  assert.equal(key('Tab',true).prevented,true);assert.equal(doc.activeElement,c.$('conversation-query'));
  assert.equal(key('Tab').prevented,true);assert.equal(doc.activeElement,c.$('navigation-close'));
  key('Escape');assert.equal(c.$('sidebar').inert,true);assert.equal(c.$('stage').inert,false);assert.equal(doc.activeElement,c.$('navigation-toggle'));
  assert.equal(c.$('message').value,'尚未送出的草稿');assert.equal(c.saved.get('mira-draft:test'),'尚未送出的草稿');
  assert.equal(c.requests.some(r=>r.method==='POST'),false);
});

test('breakpoint changes clear modal state and mobile Enter remains a newline',async()=>{
  const c=await client(()=>({}),undefined,new Map(),{presentation:{mobile:true}});
  assert.match(c.$('draft-state').textContent,/Enter 換行/);
  c.$('message').listeners.keydown({key:'Enter',preventDefault(){throw Error('Mobile Enter must not submit');}});
  c.$('navigation-toggle').onclick();c.browser.narrow.matches=false;c.browser.narrow.listeners.change();
  assert.equal(c.$('sidebar').inert,false);assert.equal(c.$('stage').inert,false);assert.equal(c.$('navigation-backdrop').hidden,true);
  assert.equal(c.browser.document.activeElement,c.$('chat-tab'));assert.match(c.$('draft-state').textContent,/Enter 送出/);
  let sent=0;c.$('composer').requestSubmit=()=>sent++;
  c.$('message').listeners.keydown({key:'Enter',preventDefault(){}});assert.equal(sent,1);
  c.$('message').listeners.keydown({key:'Enter',isComposing:true,preventDefault(){throw Error('IME');}});assert.equal(sent,1);
  c.browser.narrow.matches=true;c.browser.narrow.listeners.change();assert.equal(c.$('sidebar').inert,true);
  assert.equal(c.browser.document.activeElement,c.$('navigation-toggle'),'Resizing must not leave focus in an inert sidebar');
});

test('legacy paired logout resets an open drawer before login and does not trap login keys',async()=>{
  const c=await client(path=>path==='/api/login'?{csrf:'test'}:{},undefined,new Map(),{presentation:{mobile:true}});
  c.$('navigation-toggle').onclick();await c.$('logout').onclick();
  assert.equal(c.$('workspace').dataset.navigation,'closed');assert.equal(c.$('stage').inert,false);
  assert.equal(c.$('login').hidden,false);assert.equal(c.browser.document.activeElement,c.$('code'));
  c.browser.document.listeners.keydown({key:'Escape',preventDefault(){throw Error('Hidden drawer must not trap login keys');}});
  c.$('code').value='fixture-code';await c.$('login-form').listeners.submit({preventDefault(){}});
  assert.equal(c.$('workspace').hidden,false);assert.equal(c.$('stage').inert,false);assert.equal(c.$('workspace').dataset.navigation,'closed');
});

test('composer grows within a viewport bound without pulling a reader down the chat',async()=>{
  const c=await client(()=>({}),undefined,new Map(),{presentation:{mobile:true}}),message=c.$('message'),scroll=c.$('chat-scroll');
  Object.assign(scroll,{scrollHeight:2000,clientHeight:400,scrollTop:50});message.scrollHeight=300;
  message.listeners.input();assert.equal(message.style.height,'184px');assert.equal(message.style.overflowY,'auto');assert.equal(scroll.scrollTop,50);
  message.scrollHeight=60;message.listeners.input();assert.equal(message.style.height,'60px');assert.equal(message.style.overflowY,'hidden');
  scroll.scrollTop=1600;message.listeners.input();assert.equal(scroll.scrollTop,2000);
  c.browser.window.visualViewport={height:400,scale:1};c.browser.window.listeners.resize();
  message.scrollHeight=300;message.listeners.input();assert.equal(message.style.height,'96px');
  assert.equal(c.browser.document.documentElement.style['--viewport-height'],'400px');
});

test('drawer tab changes return to content without discarding the composer',async()=>{
  const c=await client(()=>({enabled:true,view:'test',items:[],offset:0,nextOffset:null,total:0}),undefined,new Map(),{presentation:{mobile:true}});
  c.$('message').value='保留內容';c.$('navigation-toggle').onclick();c.$('memory-tab').onclick();await settle();
  assert.equal(c.$('workspace').dataset.navigation,'closed');assert.equal(c.$('memory-panel').hidden,false);
  c.$('navigation-toggle').onclick();c.$('chat-tab').onclick();assert.equal(c.$('message').value,'保留內容');assert.equal(c.$('chat-panel').hidden,false);
  // 設定 closes the drawer too; on a phone it was left covering the page (seen 2026-12-05).
  c.$('navigation-toggle').onclick();c.$('settings-tab').onclick();
  assert.equal(c.$('workspace').dataset.navigation,'closed');assert.equal(c.$('settings-panel').hidden,false);
});

test('local launch removes its ticket before requests and opens chat without pairing or credential storage',async()=>{
  const ticket='one-use-secret',saved=new Map([['mira-conversation','prior-chat']]);
  const c=await client(path=>{assert.equal(path,'/api/local-login');return {csrf:'local-csrf'};},undefined,new Map(),{
    hash:'#launch='+ticket,saved,onFetch({path,location,elements,replacements}){
      assert.equal(location.hash,'');assert.equal(replacements.length,1);
      if(path==='/api/local-login'){assert.equal(elements.get('login').hidden,true);assert.equal(elements.get('connecting').hidden,false);}
    },session(){throw Error('A fresh launch must be consumed first');}
  });
  assert.deepEqual(c.replacements,[{state:{view:'chat'},title:'',url:'/?view=chat'}]);
  assert.equal(c.requests[0].path,'/api/local-login');assert.equal(c.requests[0].method,'POST');
  assert.equal(c.requests[0].credentials,'same-origin');assert.deepEqual(JSON.parse(c.requests[0].body),{ticket});
  assert.equal(c.requests[1].headers['X-Mira-CSRF'],undefined);
  assert.equal(c.$('workspace').hidden,false);assert.equal(c.$('login').hidden,true);assert.equal(c.$('connecting').hidden,true);
  assert.doesNotMatch(JSON.stringify([...c.saved,...c.sessionSaved]),/one-use-secret|local-csrf/);
  assert.equal(c.requests.some(r=>r.path==='/api/login'||r.path==='/api/session'),false);
});

test('expired local launch falls back to an existing session without showing pairing',async()=>{
  const c=await client(()=>({error:'invalid-launch-ticket'}),undefined,new Map(),{hash:'#launch=expired',
    onFetch({elements}){assert.equal(elements.get('login').hidden,true);}});
  assert.deepEqual(c.requests.slice(0,2).map(r=>r.path),['/api/local-login','/api/session']);
  assert.equal(c.$('workspace').hidden,false);assert.equal(c.$('error').hidden,true);
});

test('invalid launch without a session offers console reopening and retains manual pairing',async()=>{
  const c=await client(path=>path==='/api/login'?{csrf:'manual-csrf'}:{error:'invalid-launch-ticket'},undefined,new Map(),{
    hash:'#launch=invalid-secret',session:()=>({error:'login-required'})});
  assert.equal(c.$('workspace').hidden,true);assert.equal(c.$('login').hidden,false);assert.equal(c.$('connecting').hidden,true);
  assert.match(c.$('error').textContent,/請從 Mira 控制台重新開啟/);assert.doesNotMatch(c.$('error').textContent,/invalid-secret/);
  c.$('code').value='manual-secret';await c.$('login-form').listeners.submit({preventDefault(){}});
  assert.equal(c.$('workspace').hidden,false);assert.equal(c.$('code').value,'');assert.equal(c.$('error').hidden,true);
  assert.doesNotMatch(JSON.stringify([...c.saved,...c.sessionSaved]),/invalid-secret|manual-secret|manual-csrf/);
});

test('reload restores the cookie session and an ordinary unauthenticated browser retains pairing',async()=>{
  const reloaded=await client(()=>({}));
  assert.equal(reloaded.requests[0].path,'/api/session');assert.equal(reloaded.$('workspace').hidden,false);
  assert.equal(reloaded.replacements.length,0);assert.equal(reloaded.requests.some(r=>r.method==='POST'),false);
  const remote=await client(()=>({}),undefined,new Map(),{session:()=>({error:'login-required'})});
  assert.equal(remote.$('workspace').hidden,true);assert.equal(remote.$('login').hidden,false);assert.equal(remote.$('error').hidden,true);
});

test('a launch transport failure does not expose credential-bearing exception text',async()=>{
  const c=await client(()=>{throw Error('transport failed for launch=secret-leak');},undefined,new Map(),{
    hash:'#launch=secret-leak',session:()=>{throw Error('offline secret-leak');}});
  assert.match(c.$('error').textContent,/請從 Mira 控制台重新開啟/);assert.doesNotMatch(c.$('error').textContent,/secret-leak|offline|transport/);
});

const labelled={items:[{sequence:3,id:'a',workId:'chat-a',title:'海報排版修改',topic:'畢業專題'},{sequence:2,id:'b',workId:'chat-b',title:'這週的進度報告',topic:'畢業專題'},
 {sequence:1,id:'c',workId:'chat-c',title:'還沒分類的對話'}],nextBefore:null};
test('topics group conversations by the label the model wrote and open one on click',async()=>{
 const c=await client(path=>path.startsWith('/api/conversations')?labelled:{});
 c.$('topics-tab').onclick();await settle();
 assert.match(c.$('topics-list').textContent,/畢業專題（2）海報排版修改這週的進度報告還沒分類（1）還沒分類的對話/);
 assert.equal(c.$('topics-status').textContent,'1 個主題，3 段對話');assert.equal(c.requests.some(r=>r.method==='POST'),false);
 c.$('topics-query').value='進度';c.$('topics-search').onsubmit({preventDefault(){}});await settle();
 assert.equal(c.$('topics-list').textContent,'畢業專題（1）這週的進度報告');
});
test('late topic results cannot replace a newer query or fill the panel after logout',async()=>{
 const first=deferred();let opened=false,calls=0;
 const c=await client(path=>path.startsWith('/api/conversations')&&opened&&++calls===1?first.promise:path.startsWith('/api/conversations')?labelled:{});
 opened=true;c.$('topics-tab').onclick();c.$('topics-query').value='海報';c.$('topics-search').onsubmit({preventDefault(){}});await settle();
 first.resolve({items:[{sequence:9,id:'z',workId:'chat-z',title:'舊的結果',topic:'舊'}],nextBefore:null});await settle();
 assert.equal(c.$('topics-list').textContent,'畢業專題（1）海報排版修改');
 await c.$('logout').onclick();await settle();assert.equal(c.$('topics-list').textContent,'');assert.equal(c.$('topics-panel').hidden,true);
});

test('memory bodies are read on demand; the owner edits or deletes an entry directly on the page',async()=>{
  const c=await client(path=>path.startsWith('/api/memory/record')?{...detail,sourceConversation:{id:'chat-7',title:'週三的事'}}:
    path.startsWith('/api/memory/version')?{record}:path.startsWith('/api/memory/edit')||path.startsWith('/api/memory/delete')?{ok:true}:page());
  assert.equal(c.requests.some(r=>r.path.startsWith('/api/memory')),false);
  c.$('memory-tab').onclick();await settle();assert.equal(c.requests.filter(r=>r.path.startsWith('/api/memory')).length,1);
  assert.match(c.$('memory-list').textContent,/one/);
  c.$('memory-list').children[0].onclick();await settle();assert.match(c.$('memory-detail').textContent,/current-body/);
  assert.match(c.$('memory-detail').textContent,/你說的/);assert.ok(find(c.$('memory-detail'),'看當時的對話：週三的事'));
  assert.equal(c.requests.some(r=>r.path.startsWith('/api/memory/version')),false);
  find(c.$('memory-detail'),'v1（使用中）').onclick();await settle();assert.equal(c.requests.filter(r=>r.path.startsWith('/api/memory/version')).length,1);
  // Edit: the form posts the shown version, so a stale edit is refused by the host.
  find(c.$('memory-detail'),'修改').onclick();
  const form=(function search(n){if(n.className==='memory-edit')return n;for(const k of n.children??[]){const f=search(k);if(f)return f;}})(c.$('memory-detail'));
  assert.ok(form);form.children[3].value='週三下午三點有專題會議';await form.onsubmit({preventDefault(){}});await settle();
  const edit=c.requests.find(r=>r.path==='/api/memory/edit');assert.ok(edit);
  assert.deepEqual(JSON.parse(edit.body),{id:'one',version:1,title:'one',statement:'週三下午三點有專題會議'});
  // Delete asks first; declining sends nothing.
  c.$('memory-list').children[0].onclick();await settle();find(c.$('memory-detail'),'刪除').onclick();await settle();
  assert.equal(c.requests.some(r=>r.path==='/api/memory/delete'),false);
});

test('late search responses cannot replace newer search results',async()=>{
  const first=deferred(),second=deferred();let calls=0;
  const c=await client(()=>++calls===1?first.promise:second.promise);
  c.$('memory-tab').onclick();c.$('memory-query').value='new';c.$('memory-search').onsubmit({preventDefault(){}});
  second.resolve(page('new'));await settle();first.resolve(page('old'));await settle();
  assert.match(c.$('memory-list').textContent,/new/);assert.doesNotMatch(c.$('memory-list').textContent,/old/);
});

test('logout clears memory and invalidates an in-flight detail response',async()=>{
  const held=deferred();const c=await client(path=>path.startsWith('/api/memory/record')?held.promise:path==='/api/logout'?{}:page());
  c.$('memory-tab').onclick();await settle();c.$('memory-list').children[0].onclick();await settle();
  await c.$('logout').onclick();held.resolve(detail);await settle();
  assert.equal(c.$('workspace').hidden,true);assert.equal(c.$('memory-list').children.length,0);assert.equal(c.$('memory-detail').children.length,0);
  assert.equal(c.$('memory-query').value,'');
});

test('withdrawn memory exposes history without active correction actions',async()=>{
  const c=await client(path=>path.startsWith('/api/memory/record')?{...detail,current:{...record,status:'retracted'}}:page());
  c.$('memory-tab').onclick();await settle();c.$('memory-list').children[0].onclick();await settle();
  assert.equal(find(c.$('memory-detail'),'刪除'),undefined);assert.equal(find(c.$('memory-detail'),'修改'),undefined);
  assert.ok(find(c.$('memory-detail'),'v1（使用中）'));
});

test('a failed detail read still offers a return to the searchable list',async()=>{
  const c=await client(path=>{if(path.startsWith('/api/memory/record'))throw Error('offline');return page();});
  c.$('memory-tab').onclick();await settle();c.$('memory-list').children[0].onclick();await settle();
  assert.match(c.$('memory-detail').textContent,/offline/);find(c.$('memory-detail'),'返回清單').onclick();
  assert.equal(c.$('memory-detail').hidden,true);assert.equal(c.$('memory-query').focused,true);assert.equal(c.$('memory-list').children.length,1);
});

test('switching conversations preserves each unsent draft and rejects the previous memory response',async()=>{
  const held=deferred(),chats=[{id:'a',workId:'work-a',title:'A'},{id:'b',workId:'work-b',title:'B'}];
  const c=await client(path=>path.startsWith('/api/conversations')?{items:chats,nextBefore:null}:held.promise,path=>{
    const id=new URL(path,'http://test').searchParams.get('conversation')??'a';
    return {conversationId:id,workId:'work-'+id,conversationsEnabled:true,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0};
  });
  c.$('message').value='original unsent draft';c.$('message').listeners.input();c.$('memory-tab').onclick();
  find(c.$('conversation-list'),'B').onclick();await settle();
  assert.equal(c.$('message').value,'');assert.equal(c.saved.get('mira-draft:work-a'),'original unsent draft');
  c.$('message').value='different draft';c.$('message').listeners.input();held.resolve(page('old-private-memory'));await settle();
  assert.doesNotMatch(c.$('memory-list').textContent,/old-private-memory/);
  find(c.$('conversation-list'),'A').onclick();await settle();assert.equal(c.$('message').value,'original unsent draft');
  assert.equal(c.saved.get('mira-draft:work-b'),'different draft');assert.equal(c.requests.some(r=>r.method==='POST'),false);
});

test('memory export follows the selected conversation and disappears on a switch',async()=>{
  const chats=[{id:'a',workId:'work-a',title:'A'},{id:'b',workId:'work-b',title:'B'}];
  const c=await client(path=>path.startsWith('/api/conversations')?{items:chats,nextBefore:null}:page(),path=>{
    const id=new URL(path,'http://test').searchParams.get('conversation')??'a';
    return {conversationId:id,workId:'work-'+id,conversationsEnabled:true,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0};
  });
  c.$('memory-tab').onclick();await settle();
  assert.equal(c.$('memory-export-link')?.attributes.href,'/api/memory/export?conversation=a');
  find(c.$('conversation-list'),'B').onclick();await settle();
  assert.equal(c.$('memory-export-note').hidden,true);
  c.$('memory-tab').onclick();await settle();
  assert.equal(c.$('memory-export-link').attributes.href,'/api/memory/export?conversation=b');
});

test('an ambiguous new-chat acknowledgement retries the same creation key',async()=>{
  const keys=[];let failed=false;
  const c=await client((path,options)=>{
    if(path==='/api/conversations'&&options.method==='POST'){
      keys.push(JSON.parse(options.body).clientRequestId);if(!failed){failed=true;throw Error('lost acknowledgement');}
      return {id:'new',workId:'work-new',title:'New'};
    }
    return {items:[],nextBefore:null};
  },path=>({conversationId:path.includes('conversation=new')?'new':'old',workId:path.includes('conversation=new')?'work-new':'work-old',
    conversationsEnabled:true,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0}));
  await c.$('new-chat').onclick();assert.equal(c.$('new-chat').textContent,'重試建立對話');
  await c.$('new-chat').onclick();assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);assert.equal(c.sessionSaved.size,0);
  assert.equal(c.saved.get('mira-conversation'),'new');
});

const projectCatalog={items:[{id:'alpha',title:'研究專案'},{id:'beta',title:'工具專案'}]};
const projectState=path=>({conversationId:path.includes('conversation=new')?'new':'old',
  workId:path.includes('conversation=new')?'work-new':'work-old',conversationsEnabled:true,projectsEnabled:true,
  project:path.includes('conversation=new')?{id:'alpha',title:'研究專案'}:null,
  revision:1,inputs:[],calls:[],workers:[],paused:false,running:0});
test('project selection applies only to a new chat and catalogue requests stay global',async()=>{
  const posts=[];
  const c=await client((path,options)=>{
    if(path==='/api/projects')return projectCatalog;
    if(options.method==='POST'){posts.push(JSON.parse(options.body));return {id:'new',title:'New'};}
    return {items:[],nextBefore:null};
  },projectState);
  await settle();assert.equal(c.$('project-selector').hidden,false);
  assert.equal(c.$('new-chat-project').children[0].textContent,'一般對話');
  assert.equal(c.$('current-project').textContent,'這段對話可以附上文字檔');
  c.$('new-chat-project').value='alpha';
  assert.equal(c.$('current-project').textContent,'這段對話可以附上文字檔');assert.equal(posts.length,0);
  await c.$('new-chat').onclick();assert.equal(posts[0].projectId,'alpha');
  assert.equal(c.$('current-project').textContent,'這段對話可以附上文字檔');
  assert.equal(c.requests.filter(r=>r.path.startsWith('/api/projects')).every(r=>r.path==='/api/projects'),true);
  assert.equal(c.requests.filter(r=>r.method==='POST').length,1);
});

test('failed project creation keeps its original project and key across selection changes and reload',async()=>{
  const posts=[];
  const failedRoute=(path,options)=>{
    if(path==='/api/projects')return projectCatalog;
    if(options.method==='POST'){posts.push(JSON.parse(options.body));throw Error('lost acknowledgement');}
    return {items:[],nextBefore:null};
  };
  const c=await client(failedRoute,projectState);await settle();c.$('new-chat-project').value='alpha';
  await c.$('new-chat').onclick();c.$('new-chat-project').value='beta';await c.$('new-chat').onclick();
  assert.deepEqual(posts[1],posts[0]);assert.equal(posts[0].projectId,'alpha');
  const reloaded=await client((path,options)=>{
    if(path==='/api/projects')return projectCatalog;
    if(options.method==='POST'){posts.push(JSON.parse(options.body));return {id:'new',title:'New'};}
    return {items:[],nextBefore:null};
  },projectState,c.sessionSaved);
  await settle();assert.equal(reloaded.$('new-chat').textContent,'重試建立對話');
  reloaded.$('new-chat-project').value='beta';await reloaded.$('new-chat').onclick();
  assert.deepEqual(posts[2],posts[0]);assert.equal(reloaded.sessionSaved.size,0);
});

test('legacy new-chat retry keys still use the default despite a selected project',async()=>{
  let post;
  const c=await client((path,options)=>{
    if(path==='/api/projects')return projectCatalog;
    if(options.method==='POST'){post=JSON.parse(options.body);return {id:'new',title:'New'};}
    return {items:[],nextBefore:null};
  },projectState,new Map([['mira-new-chat-request','legacy-key']]));
  await settle();c.$('new-chat-project').value='alpha';await c.$('new-chat').onclick();
  assert.deepEqual(post,{clientRequestId:'legacy-key'});
});

test('logout rejects a late project catalogue and clears the current project',async()=>{
  const held=deferred();
  const c=await client(path=>path==='/api/projects'?held.promise:{items:[],nextBefore:null},
    path=>({...projectState(path),project:{id:'alpha',title:'研究專案'}}));
  assert.equal(c.$('current-project').textContent,'這段對話可以附上文字檔');
  await c.$('logout').onclick();held.resolve(projectCatalog);await settle();
  assert.equal(c.$('project-selector').hidden,true);assert.equal(c.$('new-chat-project').children.length,0);
  assert.equal(c.$('current-project').textContent,'');assert.equal(c.$('current-project').hidden,true);
});

test('legacy states omit project UI and remain able to create default chats',async()=>{
  let post;
  const c=await client((path,options)=>{
    if(options.method==='POST'){post=JSON.parse(options.body);return {id:'new',title:'New'};}
    return {items:[],nextBefore:null};
  },path=>{const {projectsEnabled,project,...state}=projectState(path);return state;});
  assert.equal(c.$('project-selector').hidden,true);assert.equal(c.$('current-project').hidden,true);
  assert.equal(c.requests.some(r=>r.path.startsWith('/api/projects')),false);
  await c.$('new-chat').onclick();assert.equal(typeof post.clientRequestId,'string');assert.equal('projectId' in post,false);
});

const sourceInput={id:'source-input',sequence:1,message:'Please work in project alpha',state:'queued'};
const routedInput={...sourceInput,state:'routed',route:{conversationId:'target',requestId:'target-input',project:{id:'alpha',profileHash:'hash'}}};
const transferred={sourceRequestId:'source-input',conversationId:'target',title:'專案工作',project:{id:'alpha',title:'研究專案'},state:'running',paused:false};
function routingState(inputs=[sourceInput],routes=[]){return path=>{
  const id=new URL(path,'http://test').searchParams.get('conversation')??'source';
  return {conversationId:id,workId:'work-'+id,title:id,revision:1,conversationsEnabled:true,
    inputs:id==='source'?inputs:[{id:'target-input',sequence:1,message:sourceInput.message,state:'running',routedFrom:'source-input'}],routes:id==='source'?routes:[],calls:[],workers:[],paused:false,running:0};
};}
const chatCatalogue=()=>({items:[{id:'source',title:'來源'},{id:'other',title:'其他對話'}],nextBefore:null});
test('historical transfers render destination progress and safe Markdown results without claiming source completion',async()=>{
  const routes=[{...transferred,state:'blocked',paused:true,outcome:{message:'**請補充條件** [unsafe](javascript:alert(1))'}}];
  const c=await client(chatCatalogue,routingState([routedInput],routes));
  const text=c.$('messages').textContent;
  assert.match(text,/已轉交到專案/);assert.match(text,/轉交後的對話目前狀態：需要處理（已暫停）/);
  assert.match(text,/請補充條件/);assert.doesNotMatch(text,/已回覆|正在處理這項工作/);
  const collect=element=>[element,...element.children.flatMap(collect)];
  assert.equal(collect(c.$('messages')).some(element=>element.attributes.href?.startsWith('javascript:')),false);
  assert.equal(c.saved.get('mira-conversation'),undefined);
  const navigate=find(c.$('messages'),'前往 研究專案：專案工作');assert.equal(navigate.type,'button');
  navigate.onclick();await settle();assert.equal(c.saved.get('mira-conversation'),'target');
});
test('only a newly observed live route for the latest input automatically follows its destination',async()=>{
  const c=await client(chatCatalogue,routingState());
  c.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(c.saved.get('mira-conversation'),'target');assert.match(c.streams[1].path,/conversation=target/);
  assert.equal(c.$('view-title').textContent,'target');assert.equal(c.requests.some(r=>r.method==='POST'),false);
  const older=await client(chatCatalogue,routingState([sourceInput,{...sourceInput,id:'newer',sequence:2}]));
  older.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(older.saved.get('mira-conversation'),undefined);assert.match(older.$('messages').textContent,/已轉交到專案/);
});

test('live routing preserves an active drawer search and still offers explicit navigation',async()=>{
  const c=await client(chatCatalogue,routingState(),new Map(),{presentation:{mobile:true}});
  c.$('navigation-toggle').onclick();c.$('conversation-query').value='研究';c.$('conversation-query').focus();
  c.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(c.saved.get('mira-conversation'),undefined);assert.equal(c.$('workspace').dataset.navigation,'open');
  assert.equal(c.$('conversation-query').value,'研究');assert.equal(c.browser.document.activeElement,c.$('conversation-query'));
  c.$('navigation-close').onclick();find(c.$('messages'),'前往 alpha：專案對話').onclick();await settle();
  assert.equal(c.saved.get('mira-conversation'),'target');assert.equal(c.requests.some(r=>r.method==='POST'),false);
});
test('route replay and reconnection preserve the selected conversation and unsent drafts',async()=>{
  const historical=await client(chatCatalogue,routingState([routedInput],[transferred]));
  historical.$('message').value='unsent';historical.$('message').listeners.input();
  historical.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(historical.$('message').value,'unsent');assert.equal(historical.saved.get('mira-conversation'),undefined);
  const draft=await client(chatCatalogue,routingState());draft.$('message').value='new unsaved draft';
  draft.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(draft.$('message').value,'new unsaved draft');assert.equal(draft.saved.get('mira-conversation'),undefined);
  assert.ok(find(draft.$('messages'),'前往 alpha：專案對話'));
  const reconnect=await client(chatCatalogue,routingState());reconnect.streams[0].onerror();reconnect.streams[0].onopen();
  reconnect.streams[0].emit({kind:'routed',data:routedInput});await settle();assert.equal(reconnect.saved.get('mira-conversation'),undefined);
});
test('pending send and competing UI operations prevent automatic route navigation',async()=>{
  const acknowledgement=deferred();const c=await client((path,options)=>options.method==='POST'?acknowledgement.promise:chatCatalogue(),routingState());
  c.$('message').value='new pending request';const sending=c.$('composer').listeners.submit({preventDefault(){}});
  c.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(c.saved.get('mira-conversation'),undefined);assert.equal(c.$('message').value,'new pending request');
  acknowledgement.resolve({...sourceInput,id:'sent',sequence:2,clientRequestId:JSON.parse(c.requests.find(r=>r.method==='POST').body).clientRequestId,message:'new pending request'});await sending;
  const detail=await client(chatCatalogue,routingState());detail.$('work-details').open=true;
  detail.streams[0].emit({kind:'routed',data:routedInput});await settle();assert.equal(detail.saved.get('mira-conversation'),undefined);
});
test('source route summaries refresh through polling without changing source item ownership',async()=>{
  let routes=[transferred];const c=await client(chatCatalogue,path=>routingState([routedInput],routes)(path));
  assert.match(c.$('messages').textContent,/目前狀態：執行中/);
  routes=[{...transferred,state:'answered',outcome:{message:'**target result**'}}];c.ticks[0]();await settle();
  assert.match(c.$('messages').textContent,/目前狀態：已回覆/);assert.match(c.$('messages').textContent,/target result/);
  assert.match(c.$('messages').textContent,/已轉交到專案/);assert.equal(c.saved.get('mira-conversation'),undefined);
});
test('source controls track active transferred work and respect independent destination pauses',async()=>{
  let sourcePaused=false,routes=[transferred];
  const c=await client((path,options)=>{
    if(options.method==='POST'){assert.match(path,/^\/api\/resume\?conversation=source$/);sourcePaused=false;return {};}
    return chatCatalogue();
  },path=>({...routingState([routedInput],routes)(path),paused:sourcePaused}));
  assert.equal(c.$('stop').hidden,false);assert.match(c.$('progress').textContent,/轉交的專案工作正在執行/);
  routes=[{...transferred,state:'queued'}];c.ticks[0]();await settle();
  assert.equal(c.$('stop').hidden,false);assert.match(c.$('progress').textContent,/轉交的專案工作已排隊/);
  sourcePaused=true;c.ticks[0]();await settle();
  assert.equal(c.$('stop').hidden,false);assert.match(c.$('progress').textContent,/來源對話已暫停；轉交的專案工作已排隊/);
  routes=[{...transferred,state:'queued',paused:true}];c.ticks[0]();await settle();
  assert.equal(c.$('stop').hidden,true);assert.equal(c.$('resume').hidden,false);
  assert.match(c.$('progress').textContent,/轉交的專案工作已暫停/);
  assert.match(c.$('messages').textContent,/排隊中（已暫停）/);
  await c.$('resume').onclick();
  assert.equal(c.$('resume').hidden,true);assert.equal(c.$('stop').hidden,true);
  assert.match(c.$('progress').textContent,/轉交的專案工作已暫停/);
  assert.match(c.$('notice').textContent,/來源對話.*目的對話的暫停狀態需在該對話處理/);
  assert.ok(find(c.$('messages'),'前往 研究專案：專案工作'));
});
test('late route events cannot navigate after conversation switching or logout',async()=>{
  const c=await client(chatCatalogue,routingState());const sourceStream=c.streams[0];
  find(c.$('conversation-list'),'其他對話').onclick();await settle();
  sourceStream.emit({kind:'routed',data:routedInput});await settle();
  assert.equal(c.saved.get('mira-conversation'),'other');assert.equal(c.$('view-title').textContent,'other');
  const logout=deferred();const leaving=await client((path,options)=>options.method==='POST'?logout.promise:chatCatalogue(),routingState());
  const operation=leaving.$('logout').onclick();leaving.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(leaving.saved.get('mira-conversation'),undefined);logout.resolve({});await operation;
  leaving.streams[0].emit({kind:'routed',data:routedInput});await settle();
  assert.equal(leaving.$('workspace').hidden,true);assert.equal(leaving.$('messages').textContent,'');
});

const routedContext={id:'context-one',status:'current',source:{workId:'origin-work',revision:2},sourceConversationId:'origin',
  turns:[{revision:2,requestId:'earlier-user',source:'user',hash:'first-hash',text:'Keep exactly these lines.\n  Preserve indentation. <script>alert(1)</script>'},
    {revision:2,requestId:'second-user',source:'user',hash:'second-hash',text:'**This is raw user text**, not an assistant reply.'}],protocol:'selected-user-turns'};
test('work details show selected exact user context without interpreting markup or navigating automatically',async()=>{
  const c=await client(chatCatalogue,path=>({...routingState()(path),routedContext}));
  const region=c.$('routed-context');assert.equal(region.hidden,false);
  assert.match(region.textContent,/轉交時帶入的前文/);
  const quotes=region.children.filter(child=>child.className==='routed-context-turn');
  assert.equal(quotes.length,2);
  assert.equal(quotes[0].children[1].textContent,routedContext.turns[0].text);
  assert.equal(quotes[1].children[1].textContent,routedContext.turns[1].text);
  assert.equal(quotes[0].children[1].children.length,0);
  assert.equal(quotes.some(quote=>find(quote,'查看這則原話的對話')),false);
  assert.equal(c.saved.get('mira-conversation'),undefined);assert.equal(c.requests.some(r=>r.method==='POST'),false);
});
test('unavailable context refresh removes cached source quotes and never renders unavailable turns',async()=>{
  let context=routedContext;const c=await client(chatCatalogue,path=>({...routingState()(path),routedContext:context}));
  assert.match(c.$('routed-context').textContent,/Keep exactly these lines/);
  context={...routedContext,status:'unavailable',turns:[{...routedContext.turns[0],text:'Must not expose invalid old quote'}],reason:'source-revision-changed'};
  c.ticks[0]();await settle();
  assert.equal(c.$('routed-context').hidden,false);assert.match(c.$('routed-context').textContent,/來源前文已無法使用.*請補充/);
  assert.doesNotMatch(c.$('routed-context').textContent,/Keep exactly|Must not expose|raw user text/);
  assert.ok(find(c.$('routed-context'),'回到來源對話'));
});
test('ordinary chats hide context and an empty current context explains only the current request was forwarded',async()=>{
  let context;const c=await client(chatCatalogue,path=>({...routingState()(path),routedContext:context}));
  assert.equal(c.$('routed-context').hidden,true);assert.equal(c.$('routed-context').textContent,'');
  context={...routedContext,turns:[]};c.ticks[0]();await settle();
  assert.equal(c.$('routed-context').hidden,false);assert.match(c.$('routed-context').textContent,/只帶入當前要求/);
  context=undefined;c.ticks[0]();await settle();
  assert.equal(c.$('routed-context').hidden,true);assert.equal(c.$('routed-context').textContent,'');
});
test('source navigation preserves destination draft and clears context while switching and on logout',async()=>{
  const held=deferred();
  const c=await client(chatCatalogue,path=>path.includes('conversation=origin')?held.promise:{...routingState()(path),routedContext});
  c.$('message').value='unsaved destination draft';
  find(c.$('routed-context'),'回到來源對話').onclick();
  assert.equal(c.saved.get('mira-draft:work-source'),'unsaved destination draft');
  assert.equal(c.saved.get('mira-conversation'),'origin');
  assert.equal(c.$('routed-context').hidden,true);assert.equal(c.$('routed-context').textContent,'');
  held.resolve({...routingState()('/api/state?conversation=origin'),routedContext:undefined});await settle();
  assert.equal(c.$('view-title').textContent,'origin');assert.equal(c.$('message').value,'');
  assert.equal(c.$('routed-context').hidden,true);
  const logout=await client(chatCatalogue,path=>({...routingState()(path),routedContext}));
  await logout.$('logout').onclick();assert.equal(logout.$('routed-context').hidden,true);assert.equal(logout.$('routed-context').textContent,'');
});

const multihopContext={...routedContext,sourceConversationId:'direct-handoff',turns:routedContext.turns.map((turn,index)=>({...turn,sourceConversationId:index?'original-b':'original-a'}))};
test('each transferred quote navigates to its original conversation while preserving drafts across multiple hops',async()=>{
  const c=await client(()=>({items:[{id:'source',title:'接收對話'}],nextBefore:null}),path=>{
    const state=routingState()(path);return {...state,routedContext:state.conversationId==='source'?multihopContext:undefined};
  });
  const quotes=()=>c.$('routed-context').children.filter(child=>child.className==='routed-context-turn');
  assert.ok(find(c.$('routed-context'),'回到來源對話'));
  assert.equal(c.saved.get('mira-conversation'),undefined);
  assert.doesNotMatch(c.$('routed-context').textContent,/original-a|original-b|direct-handoff/);
  assert.equal(quotes()[0].children[1].textContent,multihopContext.turns[0].text);
  c.$('message').value='first preserved draft';
  find(quotes()[0],'查看這則原話的對話').onclick();await settle();
  assert.equal(c.saved.get('mira-conversation'),'original-a');assert.equal(c.$('view-title').textContent,'original-a');
  assert.equal(c.saved.get('mira-draft:work-source'),'first preserved draft');
  assert.equal(c.$('routed-context').hidden,true);
  find(c.$('conversation-list'),'接收對話').onclick();await settle();
  assert.equal(c.$('message').value,'first preserved draft');
  c.$('message').value='second preserved draft';
  find(quotes()[1],'查看這則原話的對話').onclick();await settle();
  assert.equal(c.saved.get('mira-conversation'),'original-b');assert.equal(c.$('view-title').textContent,'original-b');
  assert.equal(c.saved.get('mira-draft:work-source'),'second preserved draft');
  assert.equal(c.requests.some(request=>request.method==='POST'),false);
});
test('invalidating multihop context removes quote buttons and raw texts while retaining the direct source navigation',async()=>{
  let context=multihopContext;
  const c=await client(chatCatalogue,path=>({...routingState()(path),routedContext:context}));
  assert.ok(find(c.$('routed-context'),'查看這則原話的對話'));
  context={...multihopContext,status:'unavailable',turns:[]};c.ticks[0]();await settle();
  assert.equal(find(c.$('routed-context'),'查看這則原話的對話'),undefined);
  assert.doesNotMatch(c.$('routed-context').textContent,/Keep exactly|raw user text/);
  assert.match(c.$('routed-context').textContent,/來源前文已無法使用/);
  find(c.$('routed-context'),'回到來源對話').onclick();await settle();
  assert.equal(c.saved.get('mira-conversation'),'direct-handoff');
});

const readState=(title='current')=>({workId:'test',title,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0});
const outputPage=name=>({enabled:true,items:[{publicationId:'artifact-'+'a'.repeat(64),fileId:'b'.repeat(64),sha256:'c'.repeat(64),
  path:name,name,byteLength:1,revision:1}]});
test('slow state polling has one active request and preserves one newer coalesced refresh',async()=>{
  const held=deferred();let polling=false,calls=0;
  const c=await client(()=>({}),()=>!polling?readState():++calls===1?held.promise:readState('latest'));
  polling=true;for(let i=0;i<12;i++)c.ticks[0]();await settle();assert.equal(calls,1);
  held.resolve(readState('earlier'));await settle();assert.equal(calls,2);assert.equal(c.$('view-title').textContent,'latest');
  await settle();assert.equal(calls,2);
});
test('an action finishes after its own state read while newer polling remains pending',async()=>{
  const first=deferred(),second=deferred();let polling=false,calls=0,finished=false;
  const c=await client(()=>({}),()=>!polling?readState():++calls===1?first.promise:second.promise);
  polling=true;const action=c.$('stop').onclick().then(()=>{finished=true;});await settle();assert.equal(calls,1);
  c.ticks[0]();first.resolve(readState('action observed'));await settle();assert.equal(calls,2);
  assert.equal(finished,true);assert.equal(c.$('stop').disabled,false);
  second.resolve(readState('later poll'));await action;await settle();assert.equal(c.$('view-title').textContent,'later poll');
});
test('a failed state read does not discard its queued newer refresh',async()=>{
  const held=deferred();let polling=false,calls=0;
  const c=await client(()=>({}),async()=>{
    if(!polling)return readState();if(++calls===1){await held.promise;throw Error('offline');}return readState('newer after failure');
  });
  polling=true;c.ticks[0]();c.ticks[0]();await settle();assert.equal(calls,1);
  held.resolve();await settle();assert.equal(calls,2);assert.equal(c.$('view-title').textContent,'newer after failure');
  assert.equal(c.$('connection').textContent,'已連線');
});
test('state polling releases after failure and a later poll can recover',async()=>{
  let polling=false,fail=true,calls=0;
  const c=await client(()=>({}),()=>{if(!polling)return readState();calls++;if(fail)throw Error('offline');return readState('recovered');});
  polling=true;c.ticks[0]();await settle();assert.match(c.$('connection').textContent,/連線中斷/);
  fail=false;c.ticks[0]();await settle();assert.equal(calls,2);assert.equal(c.$('view-title').textContent,'recovered');
  assert.equal(c.$('connection').textContent,'已連線');
});
test('reconnect invalidates an old state response and starts a fresh read without waiting',async()=>{
  const held=deferred();let polling=false,calls=0;
  const c=await client(()=>({}),()=>!polling?readState():++calls===1?held.promise:readState('reconnected'));
  polling=true;c.ticks[0]();c.ticks[0]();await settle();assert.equal(calls,1);
  c.streams[0].onerror();c.streams[0].onopen();await settle();assert.equal(calls,2);
  held.resolve({error:'login-required'});await settle();assert.equal(c.$('workspace').hidden,false);
  assert.equal(c.$('view-title').textContent,'reconnected');assert.equal(c.$('connection').textContent,'已連線');
  c.ticks[0]();await settle();assert.equal(calls,3);
});
test('conversation change drops queued old polls and stale authentication responses',async()=>{
  const held=deferred();let polling=false,oldCalls=0;
  const chats={items:[{id:'a',title:'A'},{id:'b',title:'B'}],nextBefore:null};
  const c=await client(()=>chats,path=>{
    const id=new URL(path,'http://test').searchParams.get('conversation')??'a';
    if(polling&&id==='a'){oldCalls++;return held.promise;}
    return {...readState(id),conversationId:id,workId:'work-'+id,conversationsEnabled:true};
  });
  polling=true;c.ticks[0]();c.ticks[0]();await settle();assert.equal(oldCalls,1);
  find(c.$('conversation-list'),'B').onclick();await settle();assert.equal(c.$('view-title').textContent,'b');
  held.resolve({error:'login-required'});await settle();assert.equal(oldCalls,1);
  assert.equal(c.$('workspace').hidden,false);assert.equal(c.$('view-title').textContent,'b');
});
test('output-list requests coalesce and still display the newer requested listing',async()=>{
  const held=deferred();let calls=0;
  const c=await client(path=>{assert.match(path,/^\/api\/outputs/);return ++calls===1?held.promise:outputPage('latest.md');});
  c.$('output-files').open=true;c.$('output-files').listeners.toggle();
  for(let i=0;i<12;i++)c.$('output-files-refresh').onclick();await settle();assert.equal(calls,1);
  held.resolve(outputPage('earlier.md'));await settle();assert.equal(calls,2);
  assert.match(c.$('output-files-list').textContent,/latest.md/);assert.doesNotMatch(c.$('output-files-list').textContent,/earlier.md/);
});
test('output-list failure releases the flight and preserves a queued newer request',async()=>{
  const held=deferred();let calls=0;
  const c=await client(async()=>{if(++calls===1){await held.promise;throw Error('offline');}return outputPage('recovered.md');});
  c.$('output-files').open=true;c.$('output-files').listeners.toggle();c.$('output-files-refresh').onclick();
  held.resolve();await settle();assert.equal(calls,2);
  assert.match(c.$('output-files-list').textContent,/recovered.md/);
  c.$('output-files-refresh').onclick();await settle();assert.equal(calls,3);
});
test('closing and reopening outputs isolates stale responses from the new listing',async()=>{
  const held=deferred();let calls=0;
  const c=await client(()=>++calls===1?held.promise:outputPage('reopened.md'));
  c.$('output-files').open=true;c.$('output-files').listeners.toggle();c.$('output-files-refresh').onclick();
  c.$('output-files').open=false;c.$('output-files').listeners.toggle();
  c.$('output-files').open=true;c.$('output-files').listeners.toggle();await settle();assert.equal(calls,2);
  held.resolve({error:'login-required'});await settle();assert.equal(c.$('workspace').hidden,false);
  assert.match(c.$('output-files-list').textContent,/reopened.md/);assert.equal(calls,2);
});
test('logout invalidates a held state read and its coalesced follow-up',async()=>{
  const held=deferred();let polling=false,calls=0;
  const c=await client(()=>({}),()=>!polling?readState():++calls===1?held.promise:readState('must not render'));
  polling=true;c.ticks[0]();c.ticks[0]();await settle();await c.$('logout').onclick();
  held.resolve(readState('old'));await settle();assert.equal(calls,1);assert.equal(c.$('workspace').hidden,true);
  assert.equal(c.$('messages').textContent,'');
});

test('private-network page opens the workspace directly and never offers pairing on connection failure',async()=>{
 const connected=await client(()=>({}),undefined,new Map(),{accessMode:'private-network'});
 assert.equal(connected.$('workspace').hidden,false);assert.equal(connected.$('login').hidden,true);assert.equal(connected.$('logout').hidden,true);
 assert.equal(connected.requests[0].path,'/api/session');assert.equal(connected.requests.some(r=>r.path==='/api/login'),false);
 const failed=await client(()=>({}),undefined,new Map(),{accessMode:'private-network',session:()=>({error:'origin-not-allowed'})});
 assert.equal(failed.$('login').hidden,true);assert.equal(failed.$('connecting').hidden,false);assert.match(failed.$('connecting').textContent,/origin-not-allowed/);assert.match(failed.$('connecting').textContent,/重新整理/);assert.doesNotMatch(failed.$('connecting').textContent,/配對碼/);
});


test('welcome actions open real controls without sending or replacing a draft',async()=>{
 const c=await client(()=>({items:[],nextBefore:null}),projectState,new Map(),{presentation:{mobile:true}});
 c.$('message').value='My unsent idea';c.$('start-idea').onclick();assert.equal(c.$('message').value,'My unsent idea');
 assert.equal(c.browser.document.activeElement,c.$('message'));
 c.$('start-files').onclick();assert.equal(c.$('input-files').open,true);
 c.$('start-continue').onclick();assert.equal(c.$('workspace').dataset.navigation,'open');
 assert.equal(c.browser.document.activeElement,c.$('conversation-query'));assert.equal(c.requests.some(r=>r.method==='POST'),false);
});
test('new chats use advertised PDF capability and a failed creation keeps the original retry binding',async()=>{
 const posts=[];const c=await client((path,options)=>{
  if(path==='/api/projects')return {items:[{id:'a',title:'ordinary'},{id:'b',title:'documents',acceptsPdf:true}]};
  if(options.method==='POST'){posts.push(JSON.parse(options.body));throw Error('lost acknowledgement');}
  return {items:[],nextBefore:null};
 },projectState);await settle();assert.equal(c.$('new-chat-project').value,'b');assert.equal(c.$('start-pdf-chat').hidden,false);
 await c.$('new-chat').onclick();c.$('new-chat-project').value='a';await c.$('new-chat').onclick();
 assert.equal(posts[0].projectId,'b');assert.deepEqual(posts[0],posts[1]);
});
test('conversation trash requires explicit confirmation, persists on host and can be restored',async()=>{
 let trashed=false;const posts=[];
 const c=await client((path,options)=>{
  if(options.method==='POST'){const body=JSON.parse(options.body);posts.push(body);trashed=body.trashed;return body;}
  if(path.startsWith('/api/conversations'))return {items:(path.includes('trash=true')===trashed)?[{id:'old',title:'kept evidence'}]:[],nextBefore:null};
  return {items:[]};
 },path=>({...projectState(path),trashed}),new Map(),{presentation:{mobile:true}});
 find(c.$('conversation-list'),'移到垃圾桶').onclick();assert.equal(posts.length,0);
 assert.equal(find(c.$('conversation-list'),'確認移到垃圾桶').focused,true);
 await find(c.$('conversation-list'),'確認移到垃圾桶').onclick();await settle();
 assert.deepEqual(posts,[{conversationId:'old',trashed:true}]);assert.equal(c.$('send').disabled,true);
 c.$('conversation-trash-toggle').onclick();await settle();await find(c.$('conversation-list'),'還原對話').onclick();await settle();
 assert.equal(posts[1].trashed,false);assert.equal(c.$('send').disabled,false);
});
test('new chat waits for the actual capability catalogue instead of racing into text-only scope',async()=>{
 const held=deferred(),posts=[];const c=await client((path,options)=>{
  if(path==='/api/projects')return held.promise;
  if(options.method==='POST'){posts.push(JSON.parse(options.body));throw Error('creation acknowledgement unavailable');}
  return {items:[],nextBefore:null};
 },projectState);
 const creating=c.$('new-chat').onclick();await settle();assert.equal(posts.length,0);
 held.resolve({items:[{id:'pdf',title:'PDF',acceptsPdf:true}]});await creating;
 assert.equal(posts.length,1);assert.equal(posts[0].projectId,'pdf');
});

test('unavailable project capabilities do not silently create an unbound conversation',async()=>{
 const posts=[];const c=await client((path,options)=>{
  if(path==='/api/projects')throw Error('catalogue unavailable');
  if(options.method==='POST')posts.push(path);return {items:[],nextBefore:null};
 },projectState);await c.$('new-chat').onclick();assert.deepEqual(posts,[]);
 assert.match(c.$('error').textContent,/尚未取得新對話/);
});


test('failed capability load recovers on new-chat click without reloading the page',async()=>{
 let ready=false,post;const c=await client((path,options)=>{
  if(path==='/api/projects'){if(!ready)throw Error('offline');return {items:[{id:'pdf',title:'PDF',acceptsPdf:true}]};}
  if(options.method==='POST'){post=JSON.parse(options.body);throw Error('ack missing');}return {items:[],nextBefore:null};
 },projectState);await settle();ready=true;await c.$('new-chat').onclick();assert.equal(post.projectId,'pdf');
});

test('PDF helper and trash explanation follow current state independently of catalogue timing',async()=>{
 let documents=false,projectsEnabled=true,trashed=false;
 const c=await client(path=>path==='/api/projects'?{items:[{id:'pdf',title:'PDF',acceptsPdf:true}]}:{items:[],nextBefore:null},
  path=>({...projectState(path),projectsEnabled,trashed,inputFiles:{policy:{documents}}}));await settle();
 assert.equal(c.$('start-pdf-chat').hidden,false);documents={format:'pdf'};c.ticks[0]();await settle();assert.equal(c.$('start-pdf-chat').hidden,true);
 projectsEnabled=false;trashed=true;c.ticks[0]();await settle();assert.equal(c.$('current-project').hidden,false);assert.match(c.$('current-project').textContent,/垃圾桶/);
});

test('pending trash-view load leaves old rows with their original action and mode',async()=>{
 const held=deferred();let holding=false;const posts=[];
 const c=await client((path,options)=>{
  if(options.method==='POST'){posts.push(JSON.parse(options.body));return posts.at(-1);}
  if(path.startsWith('/api/conversations')){if(holding&&path.includes('trash=true'))return held.promise;return {items:[{id:'old',title:'active row'}],nextBefore:null};}
  return {items:[]};
 },projectState);holding=true;c.$('conversation-trash-toggle').onclick();await settle();
 assert.equal(c.$('conversation-trash-toggle').textContent,'垃圾桶');find(c.$('conversation-list'),'移到垃圾桶').onclick();
 await find(c.$('conversation-list'),'確認移到垃圾桶').onclick();await settle();assert.equal(posts[0].trashed,true);
 assert.equal(c.$('conversation-trash-toggle').focused,true);held.resolve({items:[],nextBefore:null});await settle();
});


test('message copy uses original plain text, has feedback and does not send a new request',async()=>{
 const copied=[],state={workId:'test',revision:1,inputs:[{id:'a',sequence:1,state:'answered',message:'原始問題',outcome:{message:'**回覆**\n```js\nlet x=1;\n```'}}],calls:[],workers:[],paused:false,running:0};
 const c=await client(()=>({}),()=>state,new Map(),{copy:async value=>copied.push(value)});
 await find(c.$('messages'),'複製回答').onclick();await find(c.$('messages'),'複製訊息').onclick();
 assert.deepEqual(copied,[state.inputs[0].outcome.message,'原始問題']);assert.match(c.$('notice').textContent,/已複製/);
 assert.equal(c.requests.some(x=>x.method==='POST'),false);
 const denied=await client(()=>({}),()=>state,new Map(),{copy:async()=>{throw Error('denied');}});
 await find(denied.$('messages'),'複製回答').onclick();assert.match(denied.$('error').textContent,/長按或選取/);
});

test('rename menu cancellation preserves draft and save updates server-owned title',async()=>{
 let chat={id:'active',title:'舊名稱',workId:'work-active'};
 const c=await client((path,options)=>{
   if(path.startsWith('/api/conversations/rename')){const data=JSON.parse(options.body);assert.equal(data.expectedTitle,'舊名稱');chat={...chat,title:data.title};return chat;}
   if(path.startsWith('/api/conversations'))return {items:[chat],nextBefore:null};return {};
 },()=>({conversationId:'active',title:chat.title,workId:chat.workId,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 c.$('message').value='不要丟掉草稿';find(c.$('conversation-list'),'重新命名').onclick();
 find(c.$('conversation-list'),'取消').onclick();assert.equal(c.requests.some(x=>x.method==='POST'),false);
 find(c.$('conversation-list'),'重新命名').onclick();
 const row=c.$('conversation-list').children[0],actions=row.children[1].children[1],field=actions.children[0].children[0];
 field.value='';await find(actions,'儲存名稱').onclick();assert.match(actions.textContent,/請輸入/);
 field.value='新名稱';await find(actions,'儲存名稱').onclick();assert.match(c.$('conversation-list').textContent,/新名稱/);
 assert.equal(c.$('view-title').textContent,'新名稱');assert.equal(c.$('message').value,'不要丟掉草稿');
 assert.equal(c.requests.filter(x=>x.method==='POST').length,1);
});


test('stale rename remains visible after refreshing the changed catalogue',async()=>{
 let title='舊名稱';
 const c=await client(path=>{
   if(path.startsWith('/api/conversations/rename')){title='另一頁的新名稱';return {error:'conversation-title-changed',httpStatus:409,currentTitle:title};}
   if(path.startsWith('/api/conversations'))return {items:[{id:'active',workId:'test',title}],nextBefore:null};return {};
 },()=>({conversationId:'active',workId:'test',title,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 find(c.$('conversation-list'),'重新命名').onclick();
 const actions=c.$('conversation-list').children[0].children[1].children[1],field=actions.children[0].children[0];
 field.value='我的修改';await find(actions,'儲存名稱').onclick();
 assert.equal(c.$('error').hidden,false);assert.match(c.$('error').textContent,/另一個頁面/);
 assert.match(c.$('conversation-list').textContent,/另一頁的新名稱/);assert.equal(c.$('workspace').hidden,false);assert.equal(field.value,'我的修改');assert.equal(field.focused,true);assert.match(actions.textContent,/你的輸入仍保留/);
 assert.equal(field.attributes['aria-describedby'],actions.children[1].id);assert.equal(actions.children[1].attributes.role,'status');
});


test('repeated selection while the same conversation is loading is a quiet no-op',async()=>{
 const delayed=deferred();let delayReads=false;
 const c=await client(path=>path.startsWith('/api/conversations')?{items:[{id:'active',title:'同一段對話',workId:'test'}],nextBefore:null}:{},async()=>{
   if(delayReads)await delayed.promise;return {conversationId:'active',workId:'test',title:'同一段對話',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true};
 });
 delayReads=true;const row=find(c.$('conversation-list'),'同一段對話');row.onclick();row.onclick();assert.equal(c.$('error').hidden,true);
 delayed.resolve();await settle();await settle();assert.equal(c.$('error').hidden,true);
});


test('rename conflict retains draft and an explicit retry uses the fresh server title',async()=>{
 let title='原名稱',writes=0;
 const c=await client((path,options)=>{
   if(path.startsWith('/api/conversations/rename')){writes++;const data=JSON.parse(options.body);if(writes===1){title='遠端改名';return {error:'conversation-title-changed',httpStatus:409,currentTitle:title};}assert.equal(data.expectedTitle,'遠端改名');title=data.title;return {id:'active',workId:'test',title};}
   return path.startsWith('/api/conversations')?{items:[{id:'active',workId:'test',title}],nextBefore:null}:{};
 },()=>({conversationId:'active',workId:'test',title,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 find(c.$('conversation-list'),'重新命名').onclick();const actions=c.$('conversation-list').children[0].children[1].children[1],name=actions.children[0].children[0];name.value='我的名稱';
 await find(actions,'儲存名稱').onclick();assert.equal(name.value,'我的名稱');assert.equal(writes,1);
 await find(actions,'儲存名稱').onclick();assert.equal(title,'我的名稱');assert.equal(writes,2);assert.equal(find(c.$('conversation-list'),'我的名稱').focused,true);
});

test('focused copy control survives incoming message redraw and uses a live status without relabeling',async()=>{
 const input={id:'a',sequence:1,state:'answered',message:'問題',outcome:{message:'回答'}},state={workId:'test',revision:1,inputs:[input],calls:[],workers:[],paused:false,running:0};
 const c=await client(()=>({}),()=>state);find(c.$('messages'),'複製回答').focus();
 state.inputs=[input,{id:'b',sequence:2,state:'queued',message:'後續'}];for(const tick of c.ticks)tick();await settle();
 const copy=find(c.$('messages'),'複製回答');assert.equal(copy.focused,true);await copy.onclick();assert.equal(copy.textContent,'複製回答');assert.equal(c.$('notice').hidden,false);assert.match(c.$('notice').textContent,/回答已複製/);
});

test('message node movement double preserves native parent and move/no-op semantics',()=>{
 const doc={activeElement:null},a=new Element(),b=new Element(),first=new Element(),second=new Element();
 supportMessageNodeMoves(a,doc);supportMessageNodeMoves(b,doc);a.append(first,second);
 assert.equal(first.parentNode,a);doc.activeElement=first;a.insertBefore(first,first);assert.equal(doc.activeElement,first);
 a.insertBefore(second,first);assert.deepEqual(a.children,[second,first]);assert.equal(second.parentNode,a);
 b.insertBefore(first,null);assert.equal(first.parentNode,b);assert.deepEqual(a.children,[second]);assert.equal(doc.activeElement,null);
 assert.throws(()=>a.insertBefore(first,new Element()),{name:'NotFoundError'});assert.equal(first.parentNode,b);
 assert.throws(()=>a.insertBefore(a,null),{name:'HierarchyRequestError'});
 assert.equal(b.removeChild(first),first);assert.equal(first.parentNode,null);assert.throws(()=>b.removeChild(first),{name:'NotFoundError'});
});

test('one update in a long conversation retains all other turn nodes, focus and scroll',async()=>{
 const created=[],inputs=Array.from({length:100},(_,i)=>({id:'turn-'+i,sequence:i,state:'answered',message:'問題 '+i,outcome:{message:'**回答 '+i+'**'}}));
 const state={workId:'test',revision:1,inputs,calls:[],workers:[],paused:false,running:0};
 const c=await client(()=>({}),()=>state,new Map(),{onCreateElement:(tag,node)=>created.push({tag,node})});
 const before=[...c.$('messages').children],copy=find(before[20],'複製回答');
 copy.focus();Object.assign(c.$('chat-scroll'),{scrollHeight:10000,clientHeight:500,scrollTop:50});created.length=0;
 state.inputs=inputs.map((item,i)=>i===50?{...item,outcome:{message:'**更正後回答**'}}:item);c.ticks[0]();await settle();
 assert.equal(created.filter(x=>x.tag==='article').length,1);assert.equal(created.filter(x=>x.node.className==='markdown-body').length,1);
 for(let i=0;i<100;i++)assert.equal(c.$('messages').children[i]===before[i],i!==50);
 assert.equal(copy.ownerDocument.activeElement,copy);assert.equal(c.$('chat-scroll').scrollTop,50);
 assert.equal(before[50].parentNode,null);assert.equal(before[20].parentNode,c.$('messages'));
 created.length=0;c.ticks[0]();await settle();assert.equal(created.filter(x=>x.tag==='article').length,0);
});

test('route and paused changes update only dependent turns, and source invalidation removes old reply DOM',async()=>{
 const ordinary={id:'ordinary',sequence:1,state:'answered',message:'原要求',outcome:{message:'保留回答'}},queued={id:'queued',sequence:2,state:'queued',message:'下一件'},routed={id:'routed',sequence:3,state:'routed',message:'轉交要求',route:{conversationId:'target'}};
 const state={workId:'test',revision:1,inputs:[ordinary,queued,routed],routes:[{sourceRequestId:'routed',conversationId:'target',title:'目的對話',state:'running',outcome:{message:'舊的轉交回答'}}],calls:[],workers:[],paused:false,running:0};
 const c=await client(()=>({}),()=>state);let before=[...c.$('messages').children];
 state.paused=true;c.ticks[0]();await settle();assert.equal(c.$('messages').children[0],before[0]);assert.notEqual(c.$('messages').children[1],before[1]);assert.equal(c.$('messages').children[2],before[2]);assert.match(c.$('messages').children[1].textContent,/對話已暫停/);
 before=[...c.$('messages').children];state.routes[0].outcome.message='新的轉交回答';c.ticks[0]();await settle();
 assert.equal(c.$('messages').children[0],before[0]);assert.equal(c.$('messages').children[1],before[1]);assert.notEqual(c.$('messages').children[2],before[2]);assert.doesNotMatch(c.$('messages').textContent,/舊的轉交回答/);assert.equal(before[2].parentNode,null);
 const invalid={...ordinary,state:'blocked',outcome:{message:'來源已撤回'}};state.inputs=[invalid,queued,routed];c.streams.at(-1).emit({kind:'source-invalidated',data:invalid});
 assert.doesNotMatch(c.$('messages').textContent,/保留回答/);assert.equal(before[0].parentNode,null);assert.match(c.$('messages').textContent,/來源已撤回/);
});

test('conversation switching and login reset discard cached turns even when request IDs and content repeat',async()=>{
 const held=deferred(),item={id:'same',sequence:1,state:'answered',message:'同一段文字',outcome:{message:'同一個回答'}};
 let hold=false;const state=id=>({conversationId:id,workId:id,revision:1,inputs:[item],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true});
 const c=await client(path=>path.startsWith('/api/conversations')?{items:[{id:'a',title:'對話 A'},{id:'b',title:'對話 B'}],nextBefore:null}:path==='/api/login'?{csrf:'test'}:{},path=>{
  const id=new URLSearchParams(path.split('?')[1]).get('conversation')??'a';return id==='b'&&hold?held.promise:state(id);
 });
 const original=c.$('messages').children[0];hold=true;const switching=find(c.$('conversation-list'),'對話 B').onclick();
 assert.equal(c.$('messages').children.length,0);assert.equal(original.parentNode,null);held.resolve(state('b'));await switching;
 const other=c.$('messages').children[0];assert.notEqual(other,original);await c.$('logout').onclick();assert.equal(c.$('messages').children.length,0);assert.equal(other.parentNode,null);
 hold=false;c.$('code').value='fixture';await c.$('login-form').listeners.submit({preventDefault(){}});assert.notEqual(c.$('messages').children[0],other);assert.match(c.$('messages').textContent,/同一個回答/);
});

test('rename while selected state is still loading updates catalogue without dereferencing missing current',async()=>{
 const wait=deferred();let loading=false,title='原名稱';
 const c=await client((path,options)=>{
   if(path.startsWith('/api/conversations/rename')){title=JSON.parse(options.body).title;return {id:'active',workId:'test',title};}
   return path.startsWith('/api/conversations')?{items:[{id:'active',workId:'test',title}],nextBefore:null}:{};
 },async()=>{if(loading)await wait.promise;return {conversationId:'active',workId:'test',title,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true};});
 loading=true;find(c.$('conversation-list'),'原名稱').onclick();find(c.$('conversation-list'),'重新命名').onclick();
 const actions=c.$('conversation-list').children[0].children[1].children[1];actions.children[0].children[0].value='載入中改名';await find(actions,'儲存名稱').onclick();assert.equal(c.$('error').hidden,true);assert.match(c.$('conversation-list').textContent,/載入中改名/);
 wait.resolve();await settle();await settle();assert.equal(c.$('view-title').textContent,'載入中改名');
});

test('rename response after conversation switch reloads the current catalogue without changing the selected chat',async()=>{
 const wait=deferred();let title='對話甲',stateTitle='對話甲';
 const c=await client(async(path,options)=>{
   if(path.startsWith('/api/conversations/rename')){await wait.promise;title=JSON.parse(options.body).title;return {id:'active',workId:'test',title};}
   return path.startsWith('/api/conversations')?{items:[{id:'active',workId:'test',title},{id:'other',workId:'other',title:'對話乙'}],nextBefore:null}:{};
 },path=>({conversationId:path.includes('other')?'other':'active',workId:path.includes('other')?'other':'test',title:path.includes('other')?'對話乙':title,revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true}));
 find(c.$('conversation-list'),'重新命名').onclick();const actions=c.$('conversation-list').children[0].children[1].children[1];actions.children[0].children[0].value='甲的新名稱';const saving=find(actions,'儲存名稱').onclick();
 find(c.$('conversation-list'),'對話乙').onclick();await settle();await settle();wait.resolve();await saving;await settle();
 assert.equal(c.$('view-title').textContent,'對話乙');assert.match(c.$('conversation-list').textContent,/甲的新名稱/);
});

test('the welcome page lists upcoming reminders, and the model\'s rest and wake states are shown in plain words',async()=>{
 let state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,localModel:'stopped',
   reminders:[{id:'meeting',title:'週三下午專題會議',when:'12 月 2 日（週三）下午',days:3,date:'2026-12-02'}]};
 const c=await client(async()=>({}),async()=>state);await settle();
 assert.equal(c.$('welcome-reminders').hidden,false);
 assert.match(c.$('welcome-reminders').textContent,/接下來/);assert.match(c.$('welcome-reminders').textContent,/12 月 2 日（週三）下午週三下午專題會議/);
 assert.match(c.$('runtime-info').textContent,/Mira 先休息了，顯示卡已經讓出來/);
 state={...state,reminders:[],localModel:'starting',running:1};
 c.ticks[0]();await settle();await settle();
 assert.equal(c.$('welcome-reminders').hidden,true);
 assert.match(c.$('progress').textContent,/正在叫醒 Mira/);assert.doesNotMatch(c.$('runtime-info').textContent,/休息/);
});

test('a long turn shows how long Mira has been working, a short one shows no clock',async()=>{
 let clock=Date.UTC(2026,10,29,3);
 class FakeDate extends Date{constructor(...a){super(...(a.length?a:[clock]));}static now(){return clock;}}
 let state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:1,localModel:'running'};
 const c=await client(async()=>({}),async()=>state,new Map(),{Date:FakeDate});await settle();
 assert.equal(c.$('progress').textContent,'Mira 正在處理');
 clock+=80_000;c.ticks[0]();await settle();await settle();
 assert.equal(c.$('progress').textContent,'Mira 正在處理（已 1 分 20 秒）');
 state={...state,running:0};c.ticks[0]();await settle();await settle();
 state={...state,running:1};c.ticks[0]();await settle();await settle();
 assert.equal(c.$('progress').textContent,'Mira 正在處理');
});

test('a mode switch says in words what it just did (phones show no hover text)',async()=>{
 const state={conversationId:'active',workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,conversationsEnabled:true,
   modes:{privacy:false,discussion:false}};
 const c=await client(async(path,options)=>path.startsWith('/api/conversations/modes')?{privacy:false,discussion:false,...JSON.parse(options.body),conversationId:'active'}:{},async()=>state);
 await settle();
 assert.equal(c.$('conversation-modes').hidden,false);
 c.$('mode-privacy').checked=true;await c.$('mode-privacy').onchange();await settle();
 assert.equal(c.$('notice').hidden,false);assert.match(c.$('notice').textContent,/隱私模式開了/);
});

test('the welcome page greets by the time of day and shows Mira\'s newest diary line only when there is one',async()=>{
 let state={workId:'test',revision:1,inputs:[],calls:[],workers:[],paused:false,running:0,reminders:[],
   diary:{text:'今天陪他把海報弄完了。',at:Date.now()}};
 const c=await client(async()=>({}),async()=>state);await settle();
 assert.match(c.$('welcome-greeting').textContent,/想處理什麼？$/);
 assert.equal(c.$('welcome-diary').hidden,false);assert.match(c.$('welcome-diary').textContent,/Mira 的手帳今天陪他把海報弄完了/);
 state={...state,diary:null};c.ticks[0]();await settle();await settle();
 assert.equal(c.$('welcome-diary').hidden,true);
});

test('the memory page shows Mira\'s diary and her style changes, and a change is undone with one click',async()=>{
  let reverted=false;const at=new Date(2026,10,29,23,5).getTime();
  const view=()=>({enabled:true,entries:[{id:1,at,conversation:'c',text:'今天陪他改海報，綠色最好看。'}],
    notes:reverted?[]:[{id:1,text:'回覆開頭偶爾說「嗯嗯」',since:at}],
    changes:reverted?[{id:2,at,conversation:'owner',kind:'revert',noteId:1,before:'回覆開頭偶爾說「嗯嗯」',after:null,reason:'x',revertedBy:null},
      {id:1,at,conversation:'c',kind:'add',noteId:1,before:null,after:'回覆開頭偶爾說「嗯嗯」',reason:'他自己常這樣說',revertedBy:2}]
      :[{id:1,at,conversation:'c',kind:'add',noteId:1,before:null,after:'回覆開頭偶爾說「嗯嗯」',reason:'他自己常這樣說',revertedBy:null}]});
  const c=await client(async(path,options)=>{
    if(path==='/api/diary')return view();
    if(path==='/api/style/revert'){assert.deepEqual(JSON.parse(options.body),{changeId:1});reverted=true;return {reverted:true};}
    return {enabled:true,items:[],total:0,offset:0,nextOffset:null,view:'v'};});
  await settle();
  c.$('memory-tab').onclick();await settle();await settle();
  assert.equal(c.$('mira-self').hidden,false);
  assert.match(c.$('diary-list').textContent,/綠色最好看/);
  assert.match(c.$('style-notes').textContent,/嗯嗯/);
  assert.match(c.$('style-changes').textContent,/新增「回覆開頭偶爾說「嗯嗯」」理由：他自己常這樣說/);
  find(c.$('style-changes'),'還原').onclick();await settle();await settle();await settle();
  assert.match(c.$('style-notes').textContent,/目前沒有/);
  assert.match(c.$('style-changes').textContent,/你還原了一次修改/);
  assert.equal(find(c.$('style-changes'),'還原'),undefined);
});

test('the diary section stays hidden when the host has no diary',async()=>{
  const c=await client(async path=>path==='/api/diary'?{enabled:false}:{enabled:true,items:[],total:0,offset:0,nextOffset:null,view:'v'});
  await settle();c.$('memory-tab').onclick();await settle();await settle();
  assert.equal(c.$('mira-self').hidden,true);
});

test('a 你說的 entry does not show the 依你說的原話 placeholder; other conditions still show',async()=>{
  // 2026-11-30 browser check: every 你說的 card and detail repeated 「依你說的原話」 under 適用條件.
  const said={...record,conditions:'依你說的原話'},list={...page(),items:[{...page().items[0],conditions:'依你說的原話'}]};
  for(const [shown,entry,items] of [[false,said,list],[true,record,page()]]){
    const c=await client(path=>path.startsWith('/api/memory/record')?{...detail,current:entry}:items);
    c.$('memory-tab').onclick();await settle();
    assert.equal(/依你說的原話/.test(c.$('memory-list').textContent),false);
    c.$('memory-list').children[0].onclick();await settle();
    assert.equal(/適用條件/.test(c.$('memory-detail').textContent),shown);
    assert.equal(/依你說的原話/.test(c.$('memory-detail').textContent),false);
  }
});

test('notice bar shows dismiss button, closes on click, and copy toast auto-hides',async()=>{
  const scheduled=[];
  const state={conversationId:'active',workId:'test',revision:1,conversationsEnabled:true,modes:{privacy:false,discussion:false},
    inputs:[{id:'r1',sequence:1,state:'answered',message:'問題',outcome:{message:'回答內容'}}],calls:[],workers:[],paused:false,running:0};
  const c=await client(async()=>({}),async()=>state,new Map(),{
    setTimeout:(fn,ms)=>{const id={fn,ms,cleared:false,unref(){}};scheduled.push(id);return id;},
    clearTimeout:id=>{if(id)id.cleared=true;}
  });
  await settle();
  const copyAnswer=find(c.$('messages'),'複製回答');
  assert.ok(copyAnswer);
  await copyAnswer.onclick();await settle();
  assert.equal(c.$('notice-bar').hidden,false);
  assert.equal(c.$('notice').hidden,false);
  assert.equal(c.$('notice').textContent,'回答已複製。');
  const timer=scheduled.find(t=>t.ms===3500&&!t.cleared);
  assert.ok(timer,'copy toast schedules a 3.5s auto-hide timer');
  timer.fn();
  assert.equal(c.$('notice-bar').hidden,true);
  assert.equal(c.$('notice').hidden,true);
  assert.equal(c.$('notice').textContent,'');
  c.$('mode-privacy').checked=true;
  const route=c.$('mode-privacy');
  assert.ok(route);
  await copyAnswer.onclick();await settle();
  assert.equal(c.$('notice-bar').hidden,false);
  c.$('notice-dismiss').listeners.click();
  assert.equal(c.$('notice-bar').hidden,true);
  assert.equal(c.$('notice').textContent,'');
});

test('topics-clear resets the topic query and reloads all topics',async()=>{
  const conversations=[
    {id:'1',title:'海報排版修改',topic:'畢業專題'},
    {id:'2',title:'這週的進度報告',topic:'畢業專題'},
    {id:'3',title:'其他話題',topic:'生活'},
  ];
  const c=await client(path=>path.startsWith('/api/conversations')?{items:conversations,nextBefore:null}:[]);
  await settle();
  c.$('topics-tab').onclick();await settle();
  assert.equal(c.$('topics-clear').hidden,true);
  c.$('topics-query').value='進度';
  c.$('topics-query').listeners.input();
  assert.equal(c.$('topics-clear').hidden,false);
  c.$('topics-search').onsubmit({preventDefault(){}});await settle();
  assert.equal(c.$('topics-list').textContent,'畢業專題（1）這週的進度報告');
  c.$('topics-clear').onclick();await settle();
  assert.equal(c.$('topics-query').value,'');
  assert.equal(c.$('topics-clear').hidden,true);
  assert.match(c.$('topics-status').textContent,/2 個主題，3 段對話/);
});
