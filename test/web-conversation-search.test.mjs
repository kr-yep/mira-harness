import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';



// Regression coverage promoted from the independently prepared live-trial contract.
import {runBrowserApp} from './browser-app-loader.mjs';
const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
const markupText=html.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');

class Element {
  children=[];attributes={};dataset={};listeners={};value='';hidden=false;checked=false;text='';scrollHeight=0;scrollTop=0;clientHeight=0;
  classList={add(){},remove(){}};
  set textContent(value){this.text=String(value);this.children=[];}
  get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
  set innerHTML(_){throw Error('Unsafe HTML rendering');}
  append(...children){this.children.push(...children);}
  replaceChildren(...children){this.text='';this.children=children;}
  setAttribute(name,value){this.attributes[name]=String(value);}
  addEventListener(name,callback){this.listeners[name]=callback;}
  focus(){this.focused=true;}
}
const settle=()=>new Promise(done=>setImmediate(done));
const fire=(element,name,event={})=>{
  const handler=element[`on${name}`]??element.listeners[name];
  return handler?.call(element,event);
};
const titles=[
  {id:'research',title:'Research: Mira'},
  {id:'code',title:'Mira code'},
  {id:'private',title:'Private <img src=x onerror=alert(1)>'},
];
const state={conversationId:'active',workId:'work-active',title:'Active conversation',revision:1,
  conversationsEnabled:true,inputs:[],calls:[],workers:[],paused:false,running:0};
const makeClient=async({pages=[{items:titles,nextBefore:null}],logout=()=>({})}={})=>{
  const elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  // These nodes model the requested DOM contract for behavioral checks; markup assertions below
  // independently require the candidate's actual accessible controls.
  for(const id of ['conversation-query','conversation-search-status','conversation-clear'])
    if(!elements.has(id))elements.set(id,new Element());
  const requests=[],saved=new Map([['mira-conversation','active'],['mira-draft:work-active','saved draft']]);
  const storage=map=>({getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,String(value)),removeItem:key=>map.delete(key)});
  let pageIndex=0;
  const sandbox={document:{getElementById:id=>elements.get(id),createElement:()=>new Element()},URLSearchParams,console,
    crypto:{randomUUID:()=>String(Math.random())},EventSource:class{listeners={};constructor(path){this.path=path;}addEventListener(name,fn){this.listeners[name]=fn;}close(){this.closed=true;}},
    setInterval(){},confirm:()=>false,localStorage:storage(saved),sessionStorage:storage(new Map()),
    fetch:async(path,options)=>{
      requests.push({path,method:options.method,body:options.body});
      let value;
      if(path==='/api/session')value={csrf:'test'};
      else if(path.startsWith('/api/state'))value=state;
      else if(path.startsWith('/api/conversations')){
        pageIndex=path.includes('cursor=')?1:0;const page=pages[pageIndex]??{items:[],nextCursor:null};
        const q=new URLSearchParams(path.split('?')[1]).get('q')?.trim().toLowerCase()??'';
        value={...page,nextCursor:page.nextCursor??page.nextBefore??null,items:page.items.filter(chat=>q.split(/\s+/).every(term=>(chat.title+' '+(chat.match?.text??'')).toLowerCase().includes(term)))};
      }else if(path==='/api/logout')value=logout();
      else value={};
      return {ok:true,status:200,json:async()=>value};
    }};
  await runBrowserApp(sandbox);
  return {$:id=>elements.get(id),requests,saved};
};
const visibleTitles=c=>c.$('conversation-list').children.map(row=>row.children[0].textContent);
const setQuery=async(c,value)=>{const query=c.$('conversation-query');query.value=value;fire(query,'input');await new Promise(done=>setTimeout(done,300));};

test('full-text search has accessible controls and states its actual scope',()=>{
 assert.match(html,/id="conversation-query"[^>]*type="search"/);
 assert.match(html,/<label[^>]*for="conversation-query"/);
 assert.match(html,/id="conversation-search-status"[^>]*role="status"/);
 assert.match(markupText,/搜尋對話名稱、你的訊息和 Mira 的回答/);
});
test('search goes to the host, preserves unsent drafts, and displays answer-only matches as plain text',async()=>{
 const c=await makeClient({pages:[{items:[...titles,{id:'old',title:'舊對話',match:{kind:'answer',text:'needle <img src=x>',requestId:'old-request',revision:1}}],nextCursor:null}]});await settle();
 c.$('message').value='unsent draft';const saved=c.saved.get('mira-draft:work-active');
 await setQuery(c,'needle');assert.equal(c.$('conversation-list').children.length,1);
 assert.match(visibleTitles(c)[0],/舊對話.*Mira 回答.*needle <img src=x>/);
 assert.ok(c.requests.some(r=>r.path.includes('q=needle')));assert.equal(c.requests.some(r=>r.method==='POST'),false);
 assert.equal(c.$('message').value,'unsent draft');assert.equal(c.saved.get('mira-draft:work-active'),saved);
});
test('clear and Escape reload the catalogue and keep keyboard focus',async()=>{
 const c=await makeClient();await settle();await setQuery(c,'code');assert.equal(c.$('conversation-list').children.length,1);
 fire(c.$('conversation-clear'),'click');await settle();assert.equal(c.$('conversation-list').children.length,3);assert.equal(c.$('conversation-query').focused,true);
 await setQuery(c,'absent');assert.match(c.$('conversation-search-status').textContent,/沒有符合/);
 fire(c.$('conversation-query'),'keydown',{key:'Escape',preventDefault(){}});await settle();assert.equal(c.$('conversation-query').value,'');assert.equal(c.$('conversation-list').children.length,3);
});
test('search pagination sends the same query and opaque cursor',async()=>{
 const c=await makeClient({pages:[{items:titles,nextCursor:'opaque'},{items:[{id:'later',title:'Mira older'}],nextCursor:null}]});await settle();await setQuery(c,'Mira');
 await fire(c.$('more-chats'),'click');await settle();assert.equal(c.$('conversation-list').children.length,3);
 assert.ok(c.requests.some(r=>r.path.includes('q=Mira')&&r.path.includes('cursor=opaque')));assert.equal(c.$('more-chats').hidden,true);
});
test('logout clears search, results and any historical match',async()=>{
 const c=await makeClient();await settle();await setQuery(c,'absent');await fire(c.$('logout'),'click');
 assert.equal(c.$('conversation-query').value,'');assert.equal(c.$('conversation-list').children.length,0);assert.equal(c.$('conversation-match').hidden,true);
});

test('the plain list is grouped by when each conversation began and shows its time; search results are not grouped',async()=>{
 const now=new Date(),at=(days,hour)=>{const d=new Date(now);d.setDate(d.getDate()-days);d.setHours(hour,5,0,0);return d.getTime();};
 const c=await makeClient({pages:[{items:[{id:'new',title:'新的'},{id:'today',title:'今天的',startedAt:at(0,0)},{id:'week',title:'前天的',startedAt:at(2,9)},
   {id:'week2',title:'三天前的',startedAt:at(3,9)},{id:'old',title:'上個月的',startedAt:at(40,9)}],nextBefore:null}]});await settle();
 const rows=c.$('conversation-list').children;
 assert.deepEqual(rows.map(row=>row.dataset.group??null),['今天',null,'這週',null,'更早']);
 assert.equal(rows[0].children[0].children.length,1,'no start time, no time label');
 assert.equal(rows[1].children[0].children[1].textContent,'00:05');
 assert.equal(rows[2].children[0].children[1].textContent,'週'+'日一二三四五六'[new Date(at(2,9)).getDay()]);
 const old=new Date(at(40,9));assert.equal(rows[4].children[0].children[1].textContent,(old.getMonth()+1)+'/'+old.getDate());
 await setQuery(c,'的');assert.ok(c.$('conversation-list').children.every(row=>row.dataset.group===undefined));
});
test('each heading appears once and in order: pinned rows carry no heading, empty conversations stay with the row above',async()=>{
 // Shape of the owner's real list on 2026-12-05: an old pinned chat, this week's chats, empty chats in between,
 // and older chats whose first messages are not in creation order.
 const now=new Date(),at=days=>{const d=new Date(now);d.setDate(d.getDate()-days);d.setHours(9,0,0,0);return d.getTime();};
 const c=await makeClient({pages:[{items:[{id:'pin',title:'置頂的舊對話',pinned:true,startedAt:at(30)},{id:'w1',title:'這週一',startedAt:at(3)},
   {id:'w2',title:'這週二',startedAt:at(3)},{id:'e1',title:'新對話'},{id:'o1',title:'舊一',startedAt:at(21)},{id:'e2',title:'新對話'},
   {id:'o2',title:'舊二',startedAt:at(22)},{id:'o3',title:'舊三',startedAt:at(21)},{id:'e3',title:'新對話'}],nextBefore:null}]});await settle();
 const groups=c.$('conversation-list').children.map(row=>row.dataset.group??null);
 assert.deepEqual(groups,[null,'這週',null,null,'更早',null,null,null,null]);
});

test('unused conversations stay out of the list unless open, and 新增對話 reuses one instead of adding another',async()=>{
 const created=c=>c.requests.filter(r=>r.method==='POST'&&r.path==='/api/conversations').length;
 const open=await makeClient({pages:[{items:[{id:'active',title:'新對話',blank:true},{id:'used',title:'用過的'},{id:'spare',title:'新對話',blank:true}],nextBefore:null}]});await settle();
 assert.deepEqual(visibleTitles(open),['新對話','用過的'],'the open one shows; the other unused one does not');
 assert.match(open.$('conversation-search-status').textContent,/2 個對話/);
 await fire(open.$('new-chat'),'click');await settle();
 assert.equal(created(open),0,'already in an unused conversation: nothing new is created');
 // A reused older one is shown on top, as today's, not where it was first made.
 const reused=await makeClient({pages:[{items:[{id:'used',title:'用過的',startedAt:Date.now()-3*86400000},{id:'active',title:'新對話',blank:true}],nextBefore:null}]});await settle();
 assert.deepEqual(reused.$('conversation-list').children.map(row=>row.children[0].children[0].textContent),['新對話','用過的']);
 assert.deepEqual(reused.$('conversation-list').children.map(row=>row.dataset.group??null),['今天','這週']);
 const elsewhere=await makeClient({pages:[{items:[{id:'active',title:'用過的'},{id:'spare',title:'新對話',blank:true}],nextBefore:null}]});await settle();
 assert.deepEqual(visibleTitles(elsewhere),['用過的']);
 await fire(elsewhere.$('new-chat'),'click');await settle();await settle();
 assert.equal(created(elsewhere),0,'the unused conversation is reused');
 assert.ok(elsewhere.requests.some(r=>r.path.startsWith('/api/state')&&r.path.includes('conversation=spare')),'and opened');
 const none=await makeClient({pages:[{items:[{id:'active',title:'用過的'}],nextBefore:null}]});await settle();
 await fire(none.$('new-chat'),'click');await settle();
 assert.equal(created(none),1,'with none to reuse, a conversation is created as before');
});
test('設定 opens its own page, keeps look and late-night choices in this browser, and states the host reserve',async()=>{
 const c=await makeClient();await settle();
 fire(c.$('settings-tab'),'click');
 assert.equal(c.$('settings-panel').hidden,false);assert.equal(c.$('chat-panel').hidden,true);assert.equal(c.$('view-title').textContent,'設定');
 assert.equal(c.$('stage').dataset.page,'side','the conversation subtitle and progress line are hidden on side pages');
 assert.equal(c.$('theme-system').checked,true);assert.equal(c.$('night-reminder').checked,true);
 assert.match(c.$('reserve-setting').textContent,/20%/);
 c.$('theme-dark').checked=true;fire(c.$('theme-dark'),'change');assert.equal(c.saved.get('mira-theme'),'dark');
 c.$('theme-system').checked=true;fire(c.$('theme-system'),'change');assert.equal(c.saved.has('mira-theme'),false);
 c.$('night-reminder').checked=false;fire(c.$('night-reminder'),'change');assert.equal(c.saved.get('mira-night-off'),'1');
 fire(c.$('chat-tab'),'click');assert.equal(c.$('settings-panel').hidden,true);assert.equal(c.$('chat-panel').hidden,false);
 assert.equal(c.$('stage').dataset.page,'chat');
 assert.equal(c.requests.some(r=>r.method==='POST'),false,'nothing here talks to the host');
});
