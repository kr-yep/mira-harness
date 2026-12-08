// Web side of the owner switches and the discussion record view (owner 2026-11-26).
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createModels,fauxProvider} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
import {runBrowserApp} from './browser-app-loader.mjs';
class Element{
 children=[];dataset={};listeners={};value='';hidden=false;checked=false;open=false;text='';scrollHeight=0;scrollTop=0;clientHeight=0;classList={add(){},remove(){}};
 set textContent(v){this.text=String(v);this.children=[];}get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}set innerHTML(_){throw Error('unsafe HTML');}
 append(...v){this.children.push(...v);}replaceChildren(...v){this.text='';this.children=v;}setAttribute(){}addEventListener(k,v){this.listeners[k]=v;}focus(){}
}
const seat=(family,route,model)=>({family,route,model});
const record=selected=>({schema:'mira-discussion-1',id:'disc-1',question:'Where should the backup live?',reason:'judgment call',createdAt:1000,
  round1:[{...seat('openai','pi-discuss','gpt-x'),answer:'Move it.\nCONCLUSION: move'},{...seat('anthropic','claude-discuss','claude-x'),answer:'Keep it.\nCONCLUSION: keep'},
    {...seat('google','agy-discuss','gemini-x'),unavailable:'quota-reserve'}],labels1:['B','A',''],
  ...(selected?{selected:{label:'A',round:1,reason:'shared host',family:'anthropic',route:'claude-discuss',model:'claude-x',at:2000}}:{})});

async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-web-modes-')),accessCode=randomBytes(32).toString('base64url');
 const faux=fauxProvider({api:'web-modes',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const service=new MainService({inboxFile:join(root,'service.sqlite'),openWork:()=>openMain({directory:join(root,'main'),workId:'work',models,sources:[],authorize:async()=>({apiKey:'offline'}),grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:5}})});
 const web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0,conversations:true});
 t.after(async()=>{await web.close();await service.close();rmSync(root,{recursive:true,force:true});});
 const request=(path,data,auth)=>fetch(web.localOrigin+path,{method:data?'POST':'GET',headers:{Origin:web.origin,'Content-Type':'application/json',...auth},body:data?JSON.stringify(data):undefined});
 const login=await request('/api/login',{code:accessCode}),auth={Cookie:login.headers.get('set-cookie').split(';')[0],'X-Mira-CSRF':(await login.json()).csrf};
 return {service,request,auth,faux};
}

test('modes endpoint enforces session, CSRF, the selected conversation and an exact payload',async t=>{
 // The fixture's Main serves only the registered conversation 'chat'; another conversation proves the selection check.
 const f=await fixture(t),chat={id:'chat'},other=f.service.createConversation('modes-http'),q='?conversation='+chat.id;
 const data={conversationId:chat.id,privacy:true,discussion:false};
 assert.equal((await f.request('/api/conversations/modes'+q,{...data,conversationId:other.id},f.auth)).status,400,'must match the selected conversation');
 assert.equal((await f.request('/api/conversations/modes'+q,data)).status,401);
 assert.equal((await f.request('/api/conversations/modes'+q,data,{...f.auth,'X-Mira-CSRF':'wrong'})).status,403);
 assert.equal((await f.request('/api/conversations/modes'+q,{...data,extra:1},f.auth)).status,400);
 assert.equal((await f.request('/api/conversations/modes'+q,{...data,privacy:'on'},f.auth)).status,400);
 assert.equal((await f.request('/api/conversations/modes'+q,{conversationId:chat.id},f.auth)).status,400,'at least one switch');
 const saved=await f.request('/api/conversations/modes'+q,data,f.auth);assert.equal(saved.status,200);
 assert.deepEqual(await saved.json(),{conversationId:chat.id,privacy:true,discussion:false});
 const raw=await f.request('/api/state'+q,null,f.auth),state=await raw.json();assert.equal(raw.status,200,JSON.stringify(state).slice(0,300));
 assert.deepEqual(state.modes,{privacy:true,discussion:false});
 assert.equal(f.faux.state.callCount,0);
});

test('discussion records show labels before selection and vendors only after; the page renders switches and folded records',async t=>{
 const f=await fixture(t);let selected=false;
 const original=f.service.status.bind(f.service);
 f.service.status=async id=>{const s=await original(id);return {...s,main:{...s.main,discussions:[record(selected)]}};};
 const before=await (await f.request('/api/state',null,f.auth)).json();
 assert.equal(before.discussions.length,1);
 assert.doesNotMatch(JSON.stringify(before.discussions),/openai|anthropic|google|gpt-x|claude-x|gemini-x|discuss/);
 assert.deepEqual(before.discussions[0].round1.map(e=>e.label),['B','A',null]);
 assert.equal(before.discussions[0].round1[2].missing,'quota-reserve');
 selected=true;
 const state=await (await f.request('/api/state',null,f.auth)).json();
 assert.equal(state.discussions[0].selected.vendor,'anthropic');assert.equal(state.discussions[0].round1[0].vendor,'openai');
 // Render the page against this state.
 state.modes={privacy:true,discussion:false};
 const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8');
 const elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));const storage={getItem(){return null;},setItem(){},removeItem(){}};
 const posts=[];
 await runBrowserApp({document:{getElementById:id=>elements.get(id),createElement:tag=>Object.assign(new Element(),{tag})},URLSearchParams,console,crypto:{randomUUID:()=>'test'},
  EventSource:class{addEventListener(){}close(){}},setInterval(){},localStorage:storage,sessionStorage:storage,confirm:()=>false,
  fetch:async(path,options={})=>{if(options.method==='POST'&&path.startsWith('/api/conversations/modes')){const d=JSON.parse(options.body);posts.push(d);
    return {ok:true,status:200,json:async()=>({conversationId:d.conversationId,privacy:d.privacy,discussion:d.discussion})};}
   return {ok:true,status:200,json:async()=>path==='/api/session'?{csrf:'test'}:state};}});
 assert.equal(elements.get('conversation-modes').hidden,false);
 assert.equal(elements.get('mode-privacy').checked,true);assert.equal(elements.get('mode-discussion').checked,false);
 const text=elements.get('resource-status').textContent;
 assert.ok(text.includes('討論紀錄'));assert.ok(text.includes('選了 A（Claude）'));assert.ok(text.includes('沒有回答（quota-reserve）'));
 assert.ok(text.includes('Mira 選擇的理由：shared host'));
 // Flipping a switch posts both values for the selected conversation.
 elements.get('mode-discussion').checked=true;await elements.get('mode-discussion').onchange();
 await new Promise(r=>setTimeout(r,10));
 assert.deepEqual(posts,[{conversationId:state.conversationId,discussion:true}],'only the flipped switch is sent');
});

test('the page may load fonts and the logo only from Mira itself; font files are cacheable, the page is not',async t=>{
 const f=await fixture(t);
 const page=await f.request('/');assert.match(page.headers.get('content-security-policy'),/font-src 'self'/);
 assert.match(page.headers.get('content-security-policy'),/default-src 'none'/);assert.equal(page.headers.get('cache-control'),'no-store');
 for(const weight of ['400','700'])for(const part of ['common','rare']){
  const font=await f.request(`/fonts/wenkai-tc-${weight}-${part}-v1530.woff2`);assert.equal(font.status,200);
  assert.equal(font.headers.get('content-type'),'font/woff2');assert.match(font.headers.get('cache-control'),/immutable/);
  const bytes=Buffer.from(await font.arrayBuffer());assert.equal(bytes.subarray(0,4).toString('latin1'),'wOF2');
 }
 const logo=await f.request('/logo.png');assert.equal(logo.headers.get('content-type'),'image/png');
 const css=readFileSync(new URL('../web/style.css',import.meta.url),'utf8');
 for(const [,path] of css.matchAll(/url\((\/fonts\/[^)]+)\)/g))assert.equal((await f.request(path)).status,200,path);
 // A stray quote once made the browser drop every rule after the colour tokens.
 const bare=css.replace(/\/\*[\s\S]*?\*\//g,'');
 assert.equal((bare.match(/"/g)??[]).length%2,0,'double quotes pair up');
 assert.equal((bare.match(/\{/g)??[]).length,(bare.match(/\}/g)??[]).length,'braces balance');
});
