import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

// Scripted provider isolates HTTP/ownership contracts; it is not autonomous-model acceptance.
async function fixture(t,{workspace=true}={}){
 const dir=mkdtempSync(join(tmpdir(),'mira-web-output-')),root=join(dir,'project');mkdirSync(root);
 const name='成果.md';writeFileSync(join(root,name),'original');
 writeFileSync(join(root,'check.mjs'),'import {readFileSync} from "node:fs";import assert from "node:assert/strict";assert.match(readFileSync("成果.md","utf8"),/^\\uFEFF成果 /);');
 const models=createModels(),faux=fauxProvider({api:'web-output-test',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 let authCalls=0;
 const options={models,authorize:async()=>{authCalls++;return {apiKey:'fixture'};},sources:[],
  grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+120000},
  ...(workspace?{workspace:{root,files:[name,'check.mjs'],writablePaths:[name],execution:'trusted-local',
   checks:[{id:'format',description:'Fixture output marker',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}]}}:{})};
 let service,web;const accessCode=randomBytes(32).toString('base64url');
 const restart=async()=>{service=new MainService({inboxFile:join(dir,'service.sqlite'),openWork:id=>openMain({...options,directory:join(dir,id),workId:id})});
  web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0,conversations:true});};
 await restart();t.after(async()=>{await web.close();await service.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-web-output-'));rmSync(dir,{recursive:true,force:true});});
 return {get service(){return service;},root,name,
  get effects(){return {main:faux.state.callCount,auth:authCalls};},
  async deliver(client,content){faux.setResponses([tool('read_files',{paths:[name]}),tool('write_files',{files:[{path:name,content}]}),
   c=>{assert.deepEqual(last(c).written,[name]);return fauxAssistantMessage('Fixture output delivered');}]);
   await service.submit('chat',client,'work','Write the qualified fixture output',1);await service.waitForIdle();
   assert.equal(service.inbox.find('chat',client).state,'answered');},
  async reopen(){await web.close();await service.close();await restart();},
  postMessage(data,cookie,csrf){return fetch(web.localOrigin+'/api/messages',{method:'POST',headers:{Cookie:cookie,Origin:web.origin,'Content-Type':'application/json','X-Mira-CSRF':csrf},body:JSON.stringify(data)});},
  async login(){const res=await fetch(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:accessCode})});assert.equal(res.status,200);return res.headers.get('set-cookie').split(';')[0];},
  request(path,cookie){return fetch(web.localOrigin+path,{headers:cookie?{Cookie:cookie}:{}});}};
}
const query=file=>'/api/outputs/download?'+new URLSearchParams({publicationId:file.publicationId,fileId:file.fileId});
test('output HTTP requires session and work ownership, downloads exact checked bytes and never replays effects',async t=>{
 const f=await fixture(t);assert.equal((await f.request('/api/outputs')).status,401);assert.equal((await f.request('/api/outputs/download')).status,401);
 let cookie=await f.login();assert.deepEqual(await (await f.request('/api/outputs',cookie)).json(),{enabled:true,items:[]});assert.deepEqual(f.effects,{main:0,auth:0});
 const content='\uFEFF成果 第一版\r\nLiteral <script> is data.\r\n';await f.deliver('first',content);
 const before=f.effects;
 const page=await (await f.request('/api/outputs',cookie)).json(),file=page.items[0];assert.equal(file.name,f.name);assert.equal(file.validation,'on-download');assert.equal('content' in file,false);
 assert.doesNotMatch(JSON.stringify(page),/mira-web-output-|Literal <script>/);
 let response=await f.request(query(file),cookie);assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer());
 assert.deepEqual(bytes,Buffer.from(content));assert.equal(response.headers.get('x-mira-content-sha256'),sha(bytes));assert.equal(Number(response.headers.get('content-length')),bytes.length);
 assert.match(response.headers.get('content-disposition'),/attachment;.*filename\*=UTF-8''%E6/);assert.match(response.headers.get('cache-control'),/no-store/);
 assert.match(response.headers.get('content-type'),/text\/plain/);assert.match(response.headers.get('content-security-policy'),/default-src 'none'/);
 const other=f.service.createConversation('other');assert.equal((await f.request(query(file)+'&conversation='+other.id,cookie)).status,404);
 for(const q of ['?publicationId=../private&fileId='+file.fileId,'?publicationId='+file.publicationId+'&fileId=../private'])assert.equal((await f.request('/api/outputs/download'+q,cookie)).status,400);
 assert.equal((await f.request(query({...file,fileId:'0'.repeat(64)}),cookie)).status,404);
 assert.deepEqual(f.effects,before);
 await f.reopen();cookie=await f.login();response=await f.request(query(file),cookie);assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);assert.deepEqual(f.effects,before);
 writeFileSync(join(f.root,f.name),'external changed private bytes');response=await f.request(query(file),cookie);assert.equal(response.status,404);assert.deepEqual(await response.json(),{error:'output-file-not-readable'});
 assert.deepEqual(f.effects,before);
});
test('replaced output is unavailable under its old file identity while the new artifact remains downloadable',async t=>{
 const f=await fixture(t),cookie=await f.login();await f.deliver('first','\uFEFF成果 第一版\r\n');const old=(await (await f.request('/api/outputs',cookie)).json()).items[0];
 await f.deliver('second','\uFEFF成果 第二版\r\n');const before=f.effects,files=(await (await f.request('/api/outputs',cookie)).json()).items;
 assert.equal(files.length,1);const current=files[0];assert.notEqual(current.publicationId,old.publicationId);assert.match(current.publicationId,/^artifact-[a-f0-9]{64}$/);assert.equal((await f.request(query(old),cookie)).status,404);
 assert.equal(await (await f.request(query(current),cookie)).text(),'成果 第二版\r\n');assert.deepEqual(f.effects,before);
});
test('unconfigured output capability stays disabled and read operations make no requests',async t=>{
 const f=await fixture(t,{workspace:false}),cookie=await f.login();assert.deepEqual(await (await f.request('/api/outputs',cookie)).json(),{enabled:false,items:[]});
 assert.equal((await f.request(query({publicationId:'artifact-'+'a'.repeat(64),fileId:'b'.repeat(64)}),cookie)).status,404);assert.deepEqual(f.effects,{main:0,auth:0});
});
test('unwired attachments cannot be silently dropped by message intake',async t=>{
 const f=await fixture(t),cookie=await f.login();
 const session=await (await f.request('/api/session',cookie)).json();
 for(const extra of [{attachments:[]},{attachmentManifest:{}}]){
  const response=await f.postMessage({clientRequestId:'file-request',revision:1,message:'Use my file',...extra},cookie,session.csrf);
  assert.equal(response.status,400);assert.deepEqual(await response.json(),{error:'input-files-not-enabled'});
 }
 assert.equal(f.service.inbox.find('chat','file-request'),undefined);assert.deepEqual(f.effects,{main:0,auth:0});
});
test('a saved manifest is blocked before Main invocation while its admission receipt remains intact',async t=>{
 const f=await fixture(t);const inbox=f.service.inbox;
 const draft=inbox.registerFileDraft({conversationId:'chat',clientUploadId:'one',name:'one.txt',format:'.txt',observedMediaType:null,
  sha256:'a'.repeat(64),byteLength:10,blob:{datasetId:'inputs',sourceId:'one',version:1,hash:'a'.repeat(64)}});
 const item=inbox.submit({conversationId:'chat',clientRequestId:'file-request',binding:{workId:'work',revision:1},message:'Use my file',attachments:[{uploadId:draft.uploadId,sha256:draft.sha256}]});
 f.service.wake();await f.service.waitForIdle();const stopped=inbox.find('chat','file-request');
 assert.equal(stopped.state,'blocked');assert.match(stopped.outcome.message,/這則先沒有送出/);assert.deepEqual(stopped.attachmentManifest,item.attachmentManifest);
 await assert.rejects(f.service.submit('chat','file-request','work','Use my file',1),/input-files-not-enabled/);assert.deepEqual(f.effects,{main:0,auth:0});
});
