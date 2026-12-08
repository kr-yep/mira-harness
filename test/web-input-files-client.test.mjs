import test from 'node:test';
import assert from 'node:assert/strict';
import {createInputFiles,matchesAttachmentReceipt} from '../web/input-files.js';
class Element{
 children=[];listeners={};value='';text='';files=[];hidden=false;
 set textContent(v){this.text=String(v);this.children=[];}get textContent(){return this.text+this.children.map(c=>c.textContent).join('');}
 set innerHTML(_){throw Error('unsafe rendering');}append(...v){this.children.push(...v);}replaceChildren(...v){this.text='';this.children=v;}addEventListener(k,v){this.listeners[k]=v;}
}
const deferred=()=>{let resolve;return {promise:new Promise(r=>resolve=r),resolve};};
const tick=()=>new Promise(r=>setImmediate(r));
const f={uploadId:'one',clientUploadId:'client-one',name:'<script>.txt',sha256:'a'.repeat(64),byteLength:3,revision:1,status:'draft'};
const packet=(items=[f])=>({policy:{enabled:true,allowedExtensions:['.txt'],maxBytes:10,maxBodyBytes:1000},items});
function client(api,saved=new Map()){
 const elements=new Map(['input-file-picker','input-file-policy','input-file-list','input-file-preview'].map(id=>[id,new Element()]));let session=1,count=0;const errors=[];
 const storage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v)};
 const c=createInputFiles({document:{getElementById:id=>elements.get(id),createElement:()=>new Element()},api,context:()=>[session,'work','chat'],storage,uuid:()=>`uuid-${++count}`,onError:e=>errors.push(e)});
 c.bind({workId:'work',conversationId:'chat',inputFiles:packet()});
 const controls=()=>elements.get('input-file-list').children.flatMap(row=>row.children).filter(n=>n.onclick);
 return {c,elements,saved,errors,controls,changeSession:()=>session++};
}
const button=(c,text)=>c.controls().find(n=>n.textContent===text);
test('PDF is scoped separately and uploads original binary bytes without UTF-8 decoding',async()=>{
 const posts=[],pdf={...packet().policy,documents:{format:'pdf',maxBytes:32,allowedExtensions:['.pdf'],maxBodyBytes:1000}},bytes=new Uint8Array([37,80,68,70,45,49,46,55,10,0,255]);
 const c=client(async(path,data)=>{if(data){posts.push(data);return {};}return {policy:pdf,items:[]};});
 c.c.update({policy:pdf,items:[]});assert.equal(c.elements.get('input-file-picker').accept,'.txt,.pdf');
 const picker=c.elements.get('input-file-picker');picker.files=[{name:'binary.pdf',size:bytes.length,type:'application/pdf',arrayBuffer:async()=>bytes.buffer}];
 picker.listeners.change();await tick();assert.equal(posts.length,1);assert.deepEqual(Buffer.from(posts[0].file.dataBase64,'base64'),Buffer.from(bytes));
 assert.equal(c.errors.length,0);c.c.update(packet([]));assert.equal(picker.accept,'.txt');
 picker.files=[{name:'blocked.pdf',size:1,arrayBuffer:async()=>{throw Error('must not read');}}];picker.listeners.change();await tick();assert.equal(posts.length,1);
});

test('binary uploads preserve base64 padding and exact bytes across chunk boundaries',async()=>{
 for(const length of [0,1,2,3,24575,24576,24577,24578,49152,49153]){
  const bytes=Uint8Array.from({length},(_,i)=>(i*197+17)%256),posts=[];
  const policy={...packet().policy,documents:{format:'pdf',maxBytes:60000,allowedExtensions:['.pdf']},maxBodyBytes:100000};
  const c=client(async(path,data)=>{if(data){posts.push(data);return {};}return {policy,items:[]};});c.c.update({policy,items:[]});
  const picker=c.elements.get('input-file-picker');picker.files=[{name:'binary.pdf',size:bytes.length,type:'application/pdf',arrayBuffer:async()=>bytes.buffer}];
  picker.listeners.change();await tick();assert.equal(posts.length,1,String(length));assert.equal(posts[0].file.dataBase64,Buffer.from(bytes).toString('base64'));
  assert.equal(c.errors.length,0);assert.doesNotMatch(JSON.stringify([...c.saved]),/dataBase64/);
 }
});

test('chunked upload retains request-size rejection, conversation fence and unknown retry identity',async()=>{
 const bytes=new TextEncoder().encode('繁體😀'.repeat(5000)),calls=[],policy={enabled:true,allowedExtensions:['.txt'],maxBytes:bytes.length,maxBodyBytes:200000};
 const c=client(async(path,data)=>{if(data){calls.push(data);throw Error('lost upload response');}return {policy,items:[]};});c.c.update({policy,items:[]});
 const picker=c.elements.get('input-file-picker'),file={name:'unicode.txt',size:bytes.length,type:'text/plain',arrayBuffer:async()=>bytes.buffer};
 picker.files=[file];picker.listeners.change();await tick();assert.equal(calls.length,1);assert.equal(c.c.blocked(),true);
 await button(c,'重試上傳').onclick();assert.deepEqual(calls[1],calls[0]);assert.equal(calls[0].file.dataBase64,Buffer.from(bytes).toString('base64'));
 assert.doesNotMatch(JSON.stringify([...c.saved]),/dataBase64/);
 const limit=client(async()=>{throw Error('must not post');});limit.c.update({policy:{...policy,maxBodyBytes:100},items:[]});
 limit.elements.get('input-file-picker').files=[file];limit.elements.get('input-file-picker').listeners.change();await tick();
 assert.equal(limit.c.blocked(),false);assert.match(limit.errors[0],/超過允許的大小/);
 const held=deferred(),lateCalls=[],late=client(async(...args)=>{lateCalls.push(args);return {policy,items:[]};});late.c.update({policy,items:[]});
 late.elements.get('input-file-picker').files=[{...file,arrayBuffer:()=>held.promise}];late.elements.get('input-file-picker').listeners.change();
 late.c.bind({workId:'other',conversationId:'new',inputFiles:{policy,items:[]}});held.resolve(bytes.buffer);await tick();
 assert.deepEqual(lateCalls,[]);assert.equal(late.c.blocked(),false);assert.equal(late.errors.length,0);
});
test('PDF preview shows bounded metadata and never assumes text or successful parsing',async()=>{
 const pdf={...f,name:'document.pdf',format:'.pdf'},c=client(async()=>({...pdf,validation:'header-only',parserValidated:false}));
 c.c.update(packet([pdf]));await button(c,'預覽').onclick();assert.match(c.elements.get('input-file-preview').textContent,/送出後 Mira 會讀取需要的頁面/);
 assert.doesNotMatch(c.elements.get('input-file-preview').textContent,/undefined|字元|TypeError/);
});
test('receipt checks original ordered identities and requires a host manifest hash',()=>{
 const pending={attachments:[{uploadId:'one',sha256:f.sha256},{uploadId:'two',sha256:'b'.repeat(64)}]},manifest={hash:'c'.repeat(64),items:pending.attachments};
 assert.equal(matchesAttachmentReceipt(pending,{attachmentManifest:manifest}),true);
 assert.equal(matchesAttachmentReceipt(pending,{attachmentManifest:{...manifest,items:[...manifest.items].reverse()}}),false);
 assert.equal(matchesAttachmentReceipt(pending,{attachmentManifest:{...manifest,items:[f,{uploadId:'two',sha256:f.sha256}]}}),false);
 assert.equal(matchesAttachmentReceipt(pending,{}),false);
});
test('metadata and previews render literally; replaced revision and disconnect reject late content',async()=>{
 const held=deferred(),requests=[];const c=client(path=>{requests.push(path);return held.promise;});
 assert.match(c.elements.get('input-file-list').textContent,/<script>.txt/);const read=button(c,'預覽').onclick();
 c.c.update(packet([{...f,revision:2}]));held.resolve({...f,text:'private late text',offset:0,totalChars:17,nextOffset:null});await read;
 assert.equal(c.elements.get('input-file-preview').textContent,'');assert.match(requests[0],/sha256=a+&revision=1/);
 const second=deferred(),d=client(()=>second.promise);const reading=button(d,'預覽').onclick();d.c.clearPreview();second.resolve({...f,text:'late',offset:0,totalChars:4});await reading;
 assert.equal(d.elements.get('input-file-preview').textContent,'');
});
test('selection restores per conversation and exact receipt clears only submitted selection',()=>{
 const saved=new Map(),c=client(async()=>packet(),saved);button(c,'附加到下一則訊息').onclick();
 assert.deepEqual(c.c.attachments(),[{uploadId:'one',sha256:f.sha256}]);const restored=client(async()=>packet(),saved);
 assert.deepEqual(restored.c.attachments(),c.c.attachments());restored.c.accepted([{uploadId:'other',sha256:f.sha256}]);assert.equal(restored.c.hasSelection(),true);
 restored.c.accepted(c.c.attachments());assert.equal(restored.c.hasSelection(),false);
 restored.c.bind({workId:'other',conversationId:'new',inputFiles:packet()});assert.equal(restored.c.hasSelection(),false);
});
test('withdraw retries the same durable operation and locks attachment mutation',async()=>{
 const calls=[];const c=client(async(path,data)=>{if(data){calls.push(data);throw Error('lost result');}return packet([{...f,status:'accepted'}]);});c.c.update(packet([{...f,status:'accepted'}]));
 await button(c,'撤回此來源').onclick();await button(c,'重試撤回來源').onclick();assert.equal(calls.length,2);assert.equal(calls[0].operationId,calls[1].operationId);
 assert.match(c.elements.get('input-file-list').textContent,/原本的要求與紀錄都會保留/);assert.doesNotMatch(JSON.stringify([...c.saved]),/dataBase64/);
 c.c.lock(true);assert.ok(button(c,'重試撤回來源').disabled);
});
test('upload unknown outcome retains its ID; reload requires reselect and host receipt recovers it',async()=>{
 const calls=[],c=client(async(path,data)=>{if(data){calls.push(data);throw Error('offline');}return packet();});
 const picker=c.elements.get('input-file-picker');picker.files=[{name:'new.txt',size:3,type:'text/plain',arrayBuffer:async()=>new Uint8Array([97,98,99]).buffer}];picker.listeners.change();await tick();
 await button(c,'重試上傳').onclick();assert.equal(calls[0].clientUploadId,calls[1].clientUploadId);assert.equal(c.c.blocked(),true);
 assert.doesNotMatch(JSON.stringify([...c.saved]),/dataBase64|YWJj/);const restored=client(async()=>packet(),c.saved);assert.match(restored.elements.get('input-file-list').textContent,/重新選取原檔/);
 restored.c.update(packet([{...f,clientUploadId:calls[0].clientUploadId}]));assert.equal(restored.c.blocked(),false);assert.equal(restored.c.hasSelection(),true);
});
test('unsupported and oversized files never post; invalid UTF8 stays unsent',async()=>{
 const calls=[],c=client(async(...args)=>{calls.push(args);return packet();});const picker=c.elements.get('input-file-picker');
 picker.files=[{name:'a.pdf',size:3},{name:'large.txt',size:11}];picker.listeners.change();await tick();assert.equal(calls.length,0);
 picker.files=[{name:'bad.txt',size:1,arrayBuffer:async()=>new Uint8Array([255]).buffer}];picker.listeners.change();await tick();assert.equal(calls.length,0);assert.equal(c.c.blocked(),false);
});

import {readFileSync} from 'node:fs';
import {runBrowserApp} from './browser-app-loader.mjs';
async function browserClient({post,initialSaved=new Map(),stateItems=()=>[],conversationsEnabled=false}={}){
 const elements=new Map([...readFileSync(new URL('../web/index.html',import.meta.url),'utf8').matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
 elements.get('conversation-navigation').open=true;
 const saved=initialSaved,requests=[],storage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)};
 await runBrowserApp({document:{getElementById:id=>elements.get(id),createElement:()=>new Element()},URLSearchParams,console,localStorage:storage,sessionStorage:storage,
  crypto:{randomUUID:()=> 'request-id'},EventSource:class{addEventListener(){}close(){}},setInterval(){},confirm:()=>false,
  fetch:async(path,options)=>{requests.push({path,body:options.body});let value;
   if(path==='/api/session')value={csrf:'test'};
   else if(path.startsWith('/api/conversations'))value={items:[],nextBefore:null};
   else if(path.startsWith('/api/messages'))value=await post(JSON.parse(options.body));
   else value={workId:'work',conversationId:'chat',revision:1,inputs:stateItems(),calls:[],workers:[],inputFiles:packet(),conversationsEnabled};
   return {ok:true,status:200,json:async()=>value};}});
 return {elements,saved,requests,submit:()=>elements.get('composer').listeners.submit({preventDefault(){}})};
}
test('Enter submission freezes attachment retries; wrong receipt does not clear and matching receipt retains newly typed text',async()=>{
 const posts=[],held=deferred();let attempt=0;const c=await browserClient({post:async data=>{posts.push(data);if(++attempt===1)throw Error('lost result');return held.promise;}});
 const list=c.elements.get('input-file-list'),add=list.children[0].children.find(n=>n.textContent==='附加到下一則訊息');add.onclick();
 await c.submit();assert.equal(posts.length,0);assert.match(c.elements.get('error').textContent,/請說明要用附加檔案完成的工作/);
 c.elements.get('message').value='inspect';await c.submit();assert.deepEqual(posts[0].attachments,[{uploadId:'one',sha256:f.sha256}]);
 assert.ok(c.saved.get('mira-pending:work'));assert.ok(list.children[0].children.find(n=>n.textContent==='取消附加').disabled);
 const retry=c.submit();c.elements.get('message').value='next draft';held.resolve({id:'saved',sequence:1,state:'queued',clientRequestId:'request-id',message:'inspect',attachmentManifest:{hash:'b'.repeat(64),items:[f]}});await retry;
 assert.deepEqual(posts[1],posts[0]);assert.equal(c.saved.has('mira-pending:work'),false);assert.equal(c.elements.get('message').value,'next draft');
 const mismatch=await browserClient({post:async data=>({id:'wrong',sequence:1,state:'queued',clientRequestId:data.clientRequestId,message:data.message})});
 mismatch.elements.get('input-file-list').children[0].children.find(n=>n.textContent==='附加到下一則訊息').onclick();mismatch.elements.get('message').value='inspect';await mismatch.submit();
 assert.ok(mismatch.saved.get('mira-pending:work'),'plain message receipt cannot acknowledge attachments');
});

test('fresh browser retries host pending withdrawal with exact host operation and original revision',async()=>{
 const calls=[],pending={...f,status:'accepted',revision:2,withdrawalPending:{operationId:'host-operation',expectedFileRevision:1}};
 const c=client(async(path,data)=>{if(data){calls.push(data);throw Error('unknown network result');}return packet([pending]);});c.c.update(packet([pending]));
 assert.equal(c.c.hasSelection(),false);assert.ok(button(c,'附加到下一則訊息').disabled);await button(c,'重試撤回來源').onclick();await button(c,'重試撤回來源').onclick();
 assert.deepEqual(calls,[{uploadId:'one',revision:1,operationId:'host-operation'},{uploadId:'one',revision:1,operationId:'host-operation'}]);
});
test('accepted sources attach only by explicit choice and preserve that choice across refresh',()=>{
 const c=client(async()=>packet()),accepted={...f,status:'accepted'};c.c.update(packet([accepted]));assert.equal(c.c.hasSelection(),false);
 button(c,'附加到下一則訊息').onclick();c.c.update(packet([accepted]));assert.deepEqual(c.c.attachments(),[{uploadId:'one',sha256:f.sha256}]);
 button(c,'取消附加').onclick();assert.equal(c.c.hasSelection(),false);c.c.update(packet([accepted]));assert.equal(c.c.hasSelection(),false);
 const row=c.elements.get('input-file-list').children[0];assert.equal(row.children[0].textContent,'<script>.txt（3 bytes）已受理來源');
 assert.match(row.children[1].textContent,/來源識別[\s\S]*SHA-256/);c.c.accepted([{uploadId:'one',sha256:f.sha256}]);assert.equal(c.c.hasSelection(),false);
});
test('NUL is rejected before upload; known host format/size rejections clear unsent uploads while identity conflict keeps retry identity',async()=>{
 const nul=client(async()=>{throw Error('must not post');}),picker=nul.elements.get('input-file-picker');picker.files=[{name:'nul.txt',size:2,arrayBuffer:async()=>new Uint8Array([97,0]).buffer}];picker.listeners.change();await tick();
 assert.equal(nul.c.blocked(),false);assert.match(nul.errors[0],/NUL/);
 for(const code of ['input-file-not-utf8-text','input-file-too-large','invalid-input-file-name','input-too-large','file-draft-conflict']){
  const calls=[],c=client(async(path,data)=>{calls.push(data);throw Object.assign(Error('host rejected'),{code});});const choose=c.elements.get('input-file-picker');choose.files=[{name:'valid.txt',size:3,arrayBuffer:async()=>new Uint8Array([97,98,99]).buffer}];choose.listeners.change();await tick();
  assert.equal(c.c.blocked(),code==='file-draft-conflict',code);
  if(code==='file-draft-conflict'){await button(c,'重試上傳').onclick();assert.equal(calls[0].clientUploadId,calls[1].clientUploadId);}
  else assert.equal(button(c,'重試上傳'),undefined);
 }
});


test('conversation catalog follows host capability; responsive drawer isolation is covered by web-client',async()=>{
 const enabled=await browserClient({conversationsEnabled:true});assert.equal(enabled.elements.get('conversation-navigation').hidden,false);
 assert.equal(enabled.requests.some(request=>request.path.startsWith('/api/conversations')),true);
 const disabled=await browserClient({conversationsEnabled:false});assert.equal(disabled.elements.get('conversation-navigation').hidden,true);
 assert.equal(disabled.requests.some(request=>request.path.startsWith('/api/conversations')),false);
});
