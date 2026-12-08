import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runBrowserApp} from './browser-app-loader.mjs';
class Element{
 constructor(tag='div'){this.tagName=tag;}
 children=[];dataset={};listeners={};value='';hidden=false;text='';style={};scrollHeight=0;scrollTop=0;clientHeight=0;classList={add(){},remove(){}};
 set textContent(v){this.text=String(v);this.children=[];}get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}
 set innerHTML(_){throw Error('unsafe HTML');}append(...v){for(const child of v){child.parentNode=this;this.children.push(child);}}
 replaceChildren(...v){this.text='';this.children=[];this.append(...v);}setAttribute(){}addEventListener(k,v){this.listeners[k]=v;}focus(){}
 remove(){this.parentNode.children=this.parentNode.children.filter(child=>child!==this);}click(){this.onClick?.();}
}
const find=(element,tag)=>element.tagName===tag?element:element.children.map(child=>find(child,tag)).find(Boolean);
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const deferred=()=>{let resolve;return {promise:new Promise(done=>resolve=done),resolve};};
const file={publicationId:'artifact-'+'a'.repeat(64),fileId:'b'.repeat(64),sha256:'c'.repeat(64),revision:1,name:'成果.md',path:'notes/成果.md',byteLength:3,validation:'on-download'};
async function client({packet=()=>({enabled:true,items:[file]}),download=async()=>({size:3})}={}){
 const html=readFileSync(new URL('../web/index.html',import.meta.url),'utf8'),elements=new Map([...html.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
 const storage={getItem(){return null;},setItem(){},removeItem(){}};let tick,failState=false;
 const requests=[],objectUrls=[],revoked=[],downloads=[],body=new Element('body');
 const state={workId:'work',conversationId:'chat',revision:1,inputs:[],calls:[],workers:[]};
 await runBrowserApp({document:{hidden:false,body,getElementById:id=>elements.get(id),createElement:tag=>{const node=new Element(tag);if(tag==='a')node.onClick=()=>downloads.push({href:node.href,name:node.download});return node;}},URLSearchParams,
  URL:{createObjectURL(blob){objectUrls.push(blob);return 'blob:checked';},revokeObjectURL(url){revoked.push(url);}},setTimeout:fn=>fn(),console,
  crypto:{randomUUID:()=>'test'},EventSource:class{addEventListener(){}close(){}},setInterval(fn){tick=fn;},localStorage:storage,sessionStorage:storage,confirm:()=>false,
  fetch:async(path,options={})=>{requests.push({path,method:options.method??'GET'});if(failState&&path.startsWith('/api/state'))throw Error('offline');
   if(path.startsWith('/api/outputs/download'))return {ok:true,status:200,headers:{get:()=>file.sha256},blob:()=>download()};
   const value=path.startsWith('/api/outputs')?await packet():path==='/api/session'?{csrf:'test'}:state;
   return {ok:true,status:200,json:async()=>value};}});
 return {elements,requests,objectUrls,revoked,downloads,body,tick:()=>tick(),fail:()=>{failState=true;},
  async open(){elements.get('output-files').open=true;elements.get('output-files').listeners.toggle();await turn();await turn();}};
}
test('outputs load on demand, render literal names and download with pinned conversation and checked identity',async()=>{
 const c=await client();assert.equal(c.requests.some(r=>r.path.startsWith('/api/outputs')),false);await c.open();
 const region=c.elements.get('output-files-list');assert.match(region.textContent,/notes\/成果.md/);const control=find(region,'button');
 await control.onclick();assert.deepEqual(c.downloads,[{href:'blob:checked',name:'成果.md'}]);assert.equal(c.body.children.length,0);assert.deepEqual(c.revoked,['blob:checked']);
 assert.match(c.requests.find(r=>r.path.startsWith('/api/outputs/download')).path,/conversation=chat/);
 const row=region.children[0];c.tick();await turn();await turn();assert.equal(region.children[0],row,'unchanged polling preserves feedback and controls');assert.ok(c.requests.every(r=>r.method==='GET'));
 const literal=await client({packet:()=>({enabled:true,items:[{...file,name:'<script>.md',path:'<img onerror=1>.md'}]})});await literal.open();
 assert.match(literal.elements.get('output-files-list').textContent,/<img onerror=1>/);
});
test('withheld or replaced metadata invalidates a pending body before any object URL or download',async()=>{
 const body=deferred();let items=[file];const c=await client({packet:()=>({enabled:true,items}),download:()=>body.promise});await c.open();
 const pending=find(c.elements.get('output-files-list'),'button').onclick();await turn();items=[];c.tick();await turn();await turn();
 body.resolve({size:3});await pending;assert.deepEqual(c.objectUrls,[]);assert.deepEqual(c.downloads,[]);assert.equal(c.elements.get('output-files-list').textContent,'');
 assert.match(c.elements.get('output-files-status').textContent,/目前還沒有交付檔案/);
});
test('logout and disconnect clear output state and discard late list results',async()=>{
 const result=deferred();const c=await client({packet:()=>result.promise});c.elements.get('output-files').open=true;c.elements.get('output-files').listeners.toggle();
 await c.elements.get('logout').onclick();result.resolve({enabled:true,items:[file]});await turn();await turn();
 assert.equal(c.elements.get('output-files-list').textContent,'');assert.equal(c.elements.get('output-files').open,false);assert.deepEqual(c.downloads,[]);
 const connected=await client();await connected.open();connected.fail();connected.tick();await turn();await turn();assert.equal(connected.elements.get('output-files-list').textContent,'');
});
test('download refuses mismatching body size and never uses a server-provided filename or URL',async()=>{
 const c=await client({download:async()=>({size:4})});await c.open();await find(c.elements.get('output-files-list'),'button').onclick();
 assert.deepEqual(c.objectUrls,[]);assert.deepEqual(c.downloads,[]);assert.match(c.elements.get('output-files-list').textContent,/目前無法下載/);
});
