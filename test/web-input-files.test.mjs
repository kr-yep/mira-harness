import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainService} from '../src/runtime/main/main-service.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
async function fixture(t,{enabled=true,maxBytes=131072}={}){
 const root=mkdtempSync(join(tmpdir(),'mira-web-upload-')),models=createModels(),faux=fauxProvider({api:'web-upload',tokensPerSecond:Infinity});models.setProvider(faux.provider);let auth=0;
 const grant={id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+120000};
 const service=new MainService({inboxFile:join(root,'service.sqlite'),...(enabled?{inputFiles:{directory:root,policy:{maxBytes,allowedExtensions:['.md','.txt']}}}:{}),
  openWork:(workId,input)=>openMain({directory:root,workId,sources:[],models,grant,...input,isolatedConversationStorage:workId!=='work',authorize:async()=>{auth++;return {apiKey:'fixture'};}})});
 service.inbox.registerConversation('chat','work');const code=randomBytes(32).toString('base64url'),web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode:code,port:0,conversations:true});
 const request=(path,{data,session,raw,headers={}}={})=>fetch(web.localOrigin+path,{method:data!==undefined||raw!==undefined?'POST':'GET',
  headers:{...(session?{Cookie:session.cookie,'X-Mira-CSRF':session.csrf}:{}),...(data!==undefined||raw!==undefined?{Origin:web.origin,'Content-Type':'application/json'}:{}),...headers},
  body:raw??(data===undefined?undefined:JSON.stringify(data))});
 const login=await request('/api/login',{data:{code}}),session={cookie:login.headers.get('set-cookie').split(';')[0],csrf:(await login.json()).csrf};
 t.after(async()=>{await web.close();await service.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-web-upload-'));rmSync(root,{recursive:true,force:true});});
 const upload=(id,text,name='source.md',conversation='chat')=>request('/api/files?conversation='+conversation,{session,data:{clientUploadId:id,file:{name,dataBase64:Buffer.from(text).toString('base64')}}});
 return {service,faux,session,request,upload,get auth(){return auth;}};
}
test('HTTP uploads and previews exact UTF8 bytes above the old message cap, then Main cites the accepted version and withdrawal stays idempotent',async t=>{
 const f=await fixture(t),source='\uFEFFFIRST SOURCE LINE\r\n'+'測試文字'.repeat(8000),uploaded=await f.upload('one',source);assert.equal(uploaded.status,201);
 const file=await uploaded.json();assert.equal(file.byteLength,Buffer.byteLength(source));assert.equal(file.sha256,createHash('sha256').update(Buffer.from(source)).digest('hex'));
 assert.equal(f.auth,0);assert.equal(f.faux.state.callCount,0);const repeat=await f.upload('one',source);assert.deepEqual(await repeat.json(),file);
 let text='',offset=0;do{const page=await (await f.request('/api/files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:'1',offset:String(offset)}),{session:f.session})).json();
  assert.equal(page.sha256,file.sha256);assert.equal(page.offset,offset);assert.ok(page.text.length<=16000);text+=page.text;offset=page.nextOffset;}while(offset!==null);
 assert.equal(text,source);assert.equal(f.auth,0);
 f.faux.setResponses([()=>tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),c=>{
  const read=last(c);assert.equal(read.hash,file.sha256);assert.equal(read.text,source.slice(0,16000));
  return fauxAssistantMessage('The selected source prefix begins with FIRST SOURCE LINE.');}]);
 const envelope={clientRequestId:'message-one',message:'Read the selected source prefix and cite it.',revision:1,attachments:[{uploadId:file.uploadId,sha256:file.sha256}]};
 const accepted=await f.request('/api/messages',{session:f.session,data:envelope});assert.equal(accepted.status,202);const original=await accepted.json();await f.service.waitForIdle();
 const before=(await f.service.status('work')).main.calls;assert.equal(f.auth,2);assert.equal(f.service.inbox.get(original.id).state,'answered');
 assert.equal((await f.request('/api/messages',{session:f.session,data:envelope})).status,202);await f.service.waitForIdle();assert.equal(f.auth,2);
 const state=await (await f.request('/api/state',{session:f.session})).json();assert.equal(state.inputFiles.items[0].status,'accepted');
 const command={uploadId:file.uploadId,revision:2,operationId:'withdraw-one'};
 assert.equal((await f.request('/api/files/withdraw',{session:f.session,data:command})).status,200);
 assert.equal((await f.request('/api/files/withdraw',{session:f.session,data:command})).status,200);
 assert.equal((await f.request('/api/files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:'3'}),{session:f.session})).status,404);
 assert.equal(f.auth,2);assert.deepEqual((await f.service.status('work')).main.calls,before);
 assert.equal(f.service.inbox.get(original.id).outcome.message,'The selected source prefix begins with FIRST SOURCE LINE.');
 assert.doesNotMatch(JSON.stringify(await(await f.request('/api/state',{session:f.session})).json()),/The selected source prefix begins/);
});
test('file endpoints enforce auth/CSRF, byte/format limits, exact identities, scope and draft discard without inference',async t=>{
 const f=await fixture(t,{maxBytes:32768});
 assert.equal((await f.request('/api/files')).status,401);
 assert.equal((await f.request('/api/files',{session:{...f.session,csrf:'bad'},data:{clientUploadId:'one',file:{name:'source.md',dataBase64:''}}})).status,403);
 assert.equal((await f.upload('large','x'.repeat(32769))).status,413);
 assert.equal((await f.request('/api/files',{session:f.session,raw:'x'.repeat(65536)})).status,413);
 assert.equal((await f.upload('pdf','%PDF','source.pdf')).status,400);
 assert.equal((await f.request('/api/files',{session:f.session,data:{clientUploadId:'binary',file:{name:'source.md',dataBase64:Buffer.from([0xff,0]).toString('base64')}}})).status,400);
 const file=await(await f.upload('one','<script>alert(1)</script>')).json(),other=await(await f.upload('two','different','source.md')).json();
 assert.notEqual(file.uploadId,other.uploadId);assert.equal((await f.upload('one','different')).status,409);
 const chat=f.service.createConversation('new-chat');assert.equal((await f.request('/api/files/preview?'+new URLSearchParams({conversation:chat.id,uploadId:file.uploadId,sha256:file.sha256,revision:'1'}),{session:f.session})).status,404);
 const body={clientRequestId:'wrong',message:'Do not silently omit files.',revision:1,attachments:[{uploadId:file.uploadId,sha256:'0'.repeat(64)}]};
 assert.equal((await f.request('/api/messages',{session:f.session,data:body})).status,409);assert.equal(f.service.inbox.find('chat','wrong'),undefined);
 assert.equal((await f.request('/api/files/discard',{session:f.session,data:{uploadId:file.uploadId,revision:1}})).status,200);
 assert.equal((await f.request('/api/files/discard',{session:f.session,data:{uploadId:file.uploadId,revision:1}})).status,200);
 assert.equal((await f.request('/api/files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:'2'}),{session:f.session})).status,404);
 assert.equal(f.auth,0);assert.equal(f.faux.state.callCount,0);
});
test('disabled intake rejects attachments and upload instead of silently sending text',async t=>{
 const f=await fixture(t,{enabled:false});assert.deepEqual(await(await f.request('/api/files',{session:f.session})).json(),{policy:{enabled:false},items:[]});
 assert.equal((await f.upload('one','source')).status,400);
 assert.equal((await f.request('/api/messages',{session:f.session,data:{clientRequestId:'one',message:'source',revision:1,attachments:[]}})).status,400);
 assert.equal(f.auth,0);assert.equal(f.service.inbox.list('work').length,0);
});
test('a delayed private preview cannot disclose its body after logout',async t=>{
 const f=await fixture(t),file=await(await f.upload('one','PRIVATE LATE PREVIEW')).json(),original=f.service.previewFile.bind(f.service);let enter,release;
 const entered=new Promise(ok=>enter=ok),wait=new Promise(ok=>release=ok);f.service.previewFile=async(...args)=>{const value=await original(...args);enter();await wait;return value;};
 const pending=f.request('/api/files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:'1'}),{session:f.session});await entered;
 assert.equal((await f.request('/api/logout',{session:f.session,data:{}})).status,200);release();const result=await pending;
 assert.equal(result.status,401);assert.doesNotMatch(await result.text(),/PRIVATE LATE PREVIEW/);assert.equal(f.auth,0);
});
test('a preview captured before withdrawal cannot disclose old source bytes after its delayed response resumes',async t=>{
 const f=await fixture(t),file=await(await f.upload('one','PRIVATE WITHDRAWN PREVIEW')).json();await f.service.stopWork('work');
 await f.service.submit('chat','one','work','Read selected source.',1,[{uploadId:file.uploadId,sha256:file.sha256}]);
 const original=f.service.previewFile.bind(f.service);let enter,release;const entered=new Promise(ok=>enter=ok),wait=new Promise(ok=>release=ok);
 f.service.previewFile=async(...args)=>{const value=await original(...args);enter();await wait;return value;};
 const pending=f.request('/api/files/preview?'+new URLSearchParams({uploadId:file.uploadId,sha256:file.sha256,revision:'2'}),{session:f.session});await entered;
 await f.service.withdrawFile('chat',file.uploadId,2,'withdraw-delayed-preview');release();const result=await pending;
 assert.equal(result.status,404);assert.doesNotMatch(await result.text(),/PRIVATE WITHDRAWN PREVIEW/);assert.equal(f.auth,0);
});
