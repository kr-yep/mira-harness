import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainService} from '../src/runtime/main/main-service.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-web-file-view-')),models=createModels(),faux=fauxProvider({api:'web-file-view',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 const grant={id:'main',provider:'faux',model:'faux-1',maxCalls:5,expiresAt:Date.now()+120000};let authCalls=0;
 const service=new MainService({inboxFile:join(root,'service.sqlite'),inputFiles:{directory:root,policy:{maxBytes:65536,allowedExtensions:['.md']}},
  openWork:(workId,input)=>openMain({directory:root,workId,models,grant,sources:[],...input,authorize:async()=>{authCalls++;return {apiKey:'test'};}})});
 service.inbox.registerConversation('chat','work');const file=await service.uploadFile('chat','one',{name:'source.md',dataBase64:Buffer.from('source').toString('base64')});
 faux.setResponses([fauxAssistantMessage('SOURCE-DERIVED-PRIVATE-TEXT')]);
 const item=await service.submit('chat','one','work','Read attached source.',1,[{uploadId:file.uploadId,sha256:file.sha256}]);await service.waitForIdle();
 const accessCode=randomBytes(32).toString('base64url'),web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0});
 const request=(path,{session,data,signal}={})=>fetch(web.localOrigin+path,{signal,method:data===undefined?'GET':'POST',headers:{...(session?{Cookie:session.cookie,'X-Mira-CSRF':session.csrf}:{}),...(data===undefined?{}:{Origin:web.origin,'Content-Type':'application/json'})},body:data===undefined?undefined:JSON.stringify(data)});
 const login=await request('/api/login',{data:{code:accessCode}}),session={cookie:login.headers.get('set-cookie').split(';')[0],csrf:(await login.json()).csrf};
 t.after(async()=>{await web.close();await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-web-file-view-'));rmSync(root,{recursive:true,force:true});});
 return {service,file,item,request,session,get authCalls(){return authCalls;},get calls(){return faux.state.callCount;}};
}
async function eventText(reader,pattern){
 let text='';for(;;){const read=await reader.read();if(read.done)return text;text+=new TextDecoder().decode(read.value);if(pattern.test(text))return text;}
}
test('authenticated state and live/replayed SSE hide withdrawn old outcomes while original private records stay intact',async t=>{
 const f=await fixture(t),before=f.service.inbox.get(f.item.id),cursor=f.service.inbox.events('chat').at(-1).sequence;
 assert.match(JSON.stringify(await (await f.request('/api/state',{session:f.session})).json()),/SOURCE-DERIVED-PRIVATE-TEXT/);
 const abort=new AbortController(),stream=await f.request('/api/events?after='+cursor,{session:f.session,signal:abort.signal}),reader=stream.body.getReader();
 try{await f.service.withdrawFile('chat',f.file.uploadId,2,'withdraw-one');const text=await eventText(reader,/source-invalidated/);
  assert.match(text,/source-invalidated/);assert.doesNotMatch(text,/SOURCE-DERIVED-PRIVATE-TEXT/);
  assert.doesNotMatch(JSON.stringify(await (await f.request('/api/state',{session:f.session})).json()),/SOURCE-DERIVED-PRIVATE-TEXT/);
  assert.deepEqual(f.service.inbox.get(f.item.id),before);assert.equal(f.authCalls,1);assert.equal(f.calls,1);
 }finally{abort.abort();await reader.cancel().catch(()=>{});}
 const replayAbort=new AbortController(),replay=await f.request('/api/events?after=0',{session:f.session,signal:replayAbort.signal}),replayReader=replay.body.getReader();
 try{assert.doesNotMatch(await eventText(replayReader,/source-invalidated/),/SOURCE-DERIVED-PRIVATE-TEXT/);}finally{replayAbort.abort();await replayReader.cancel().catch(()=>{});}
 assert.equal(f.authCalls,1);assert.equal(f.calls,1);
});
test('source inspection finishing after logout cannot write any late SSE body to the revoked session',async t=>{
 const f=await fixture(t),original=f.service.events.bind(f.service);let release,entered;const wait=new Promise(ok=>release=ok),started=new Promise(ok=>entered=ok);
 f.service.events=async(...args)=>{entered();await wait;return original(...args);};
 const stream=await f.request('/api/events?after=0',{session:f.session}),reader=stream.body.getReader();await started;
 try{assert.equal((await f.request('/api/logout',{session:f.session,data:{}})).status,200);release();
  assert.doesNotMatch(await eventText(reader,/SOURCE-DERIVED-PRIVATE-TEXT/),/SOURCE-DERIVED-PRIVATE-TEXT/);
  assert.equal(f.authCalls,1);assert.equal((await f.request('/api/state',{session:f.session})).status,401);
 }finally{release();await reader.cancel().catch(()=>{});}
});
