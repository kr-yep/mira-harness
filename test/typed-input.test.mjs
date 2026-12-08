import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ServiceInbox,assertInboxAttachmentManifest} from '../src/runtime/main/service-inbox.ts';
import {InputFileStore,inputFileProfile,documentInputProfile} from '../src/runtime/knowledge/input-file-store.ts';
import {InputFileTools} from '../src/runtime/knowledge/input-file-tools.ts';
import {AcceptedInputResolver} from '../src/runtime/main/accepted-input-resolver.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
const policy={maxBytes:65536,allowedExtensions:['.txt','.md']},documentPolicy={maxBytes:8*1024*1024};
const project={id:'docs',profileHash:'a'.repeat(64)};
const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.from([0,255,254,1]),Buffer.alloc(5*1024*1024,0x81)]);
const text=Buffer.from('\ufefflegacy 原始\r\nvalue 42\r\n');
const envelope=(name,bytes)=>({name,dataBase64:bytes.toString('base64'),mediaType:'observational/type'});
function fixture(t,docs=true){
 const temp=fs.realpathSync(tmpdir()),root=fs.realpathSync(fs.mkdtempSync(join(temp,'mira-typed-input-'))),inboxFile=join(root,'service.sqlite');
 const inbox=new ServiceInbox(inboxFile);inbox.registerConversation('chat','work',project);inbox.registerConversation('other','other-work',project);
 const authority=new WorkAuthority(join(root,'work.sqlite'));authority.create('work');
 const journal=new MainJournal(join(root,'main.sqlite'),{id:'fixture',provider:'faux',model:'faux',maxCalls:2,expiresAt:Date.now()+600000});
 let store=new InputFileStore({directory:root,workId:'work',inbox,policy,...(docs?{documentPolicy}:{})});
 const stores=[store],binding={workId:'work',revision:1};
 t.after(()=>{stores.forEach(store=>store.close());journal.close();authority.close();inbox.close();
  const actual=fs.realpathSync(root),r=relative(temp,actual);assert.equal(actual,root);assert.equal(resolve(root),root);assert.ok(r&&!r.startsWith('..')&&!isAbsolute(r));fs.rmSync(actual,{recursive:true,force:true});});
 const tools=(provider=store.forMain(),current=binding,extra={})=>new InputFileTools({provider,directory:root,binding:current,project,journal,
  guard:()=>authority.assertCurrent(current),bindingGuard:()=>authority.assertCurrent(current),currentRequest:()=>currentRequest,...extra});
 let currentRequest='none';
 return {root,inboxFile,inbox,journal,authority,binding,tools,get store(){return store;},
  upload:(id,name,bytes)=>store.upload('chat',id,envelope(name,bytes)),
  submit(files){const input=inbox.submit({conversationId:'chat',clientRequestId:'request',binding,message:'Read the admitted mixed sources',attachments:files.map(file=>({uploadId:file.uploadId,sha256:file.sha256}))});currentRequest=input.id;return input;},
  start(input){const claim=inbox.claimNext('executor');assert.equal(claim.request.id,input.id);const adapter=tools();adapter.admit(input.id,1,input.message,{requestId:input.id,revision:1,message:input.message});return {claim,adapter};},
  reopen(){store.close();store=new InputFileStore({directory:root,workId:'work',inbox,policy,...(docs?{documentPolicy}:{})});stores.push(store);return store;}};
}
const call=async(adapter,name,args={})=>JSON.parse((await adapter.extension().tools.find(t=>t.name===name).execute(args)).output[0].text);
function owner(f,input,provider=f.store.forMain()){
 const resolver=new AcceptedInputResolver({provider,workId:'work',project});return {resolver,owner:resolver.owner(provider.request(input.id))};
}
test('legacy profile, canonical blob JSON, ordered manifest and saved owner remain exact with PDF opt-in',t=>{
 const f=fixture(t),profile=inputFileProfile({directory:f.root,workId:'work',policy});
 const expectedProfile={storeDirectory:join(resolve(f.root),'.knowledge','input-files'),projectId:'i-'+digest({workId:'work'})};
 assert.equal(profile.identity,digest({kind:'private-input-files',version:1,workId:'work',...expectedProfile,policy}));assert.equal(f.store.identity,profile.identity);
 const file=f.upload('legacy','source.txt',text),datasetId='u-'+digest({conversationId:'chat',clientUploadId:'legacy'}),hash=createHash('sha256').update(text).digest('hex');
 assert.equal(JSON.stringify(file.blob),JSON.stringify({datasetId,sourceId:'file',version:1,hash}));
 const input=f.submit([file]),metadata={conversationId:'chat',clientUploadId:'legacy',name:'source.txt',format:'.txt',observedMediaType:'observational/type',sha256:hash,byteLength:text.length,
  blob:{datasetId,sourceId:'file',version:1,hash},uploadId:file.uploadId,workId:'work',project:{...project}};
 const golden=JSON.stringify({hash:createHash('sha256').update(JSON.stringify([metadata])).digest('hex'),items:[metadata]});
 assert.equal(JSON.stringify(input.attachmentManifest),golden);f.start(input);
 const saved=f.journal.entries('file-input-owner:work:')[0];assert.equal(JSON.stringify(saved),JSON.stringify({identity:profile.identity,requestId:input.id,binding:f.binding,messageHash:digest(input.message),manifest:input.attachmentManifest}));
 const reopened=f.reopen();assert.equal(reopened.identity,profile.identity);assert.equal(JSON.stringify(f.inbox.get(input.id).attachmentManifest),golden);
});
test('mixed manifest preserves order; common resolver validates whole owner before any kind filter',async t=>{
 const f=fixture(t),a=f.upload('text','text.txt',text),b=f.upload('pdf','paper.pdf',pdf),input=f.submit([b,a]),{adapter}=f.start(input);
 assert.deepEqual(input.attachmentManifest.items.map(f=>f.blob.kind??'text'),['document','text']);
 assert.equal(input.attachmentManifest.hash,createHash('sha256').update(JSON.stringify(input.attachmentManifest.items)).digest('hex'));
 const r=owner(f,input);assert.deepEqual(r.resolver.resolve(r.owner,'text').map(f=>f.uploadId),[a.uploadId]);assert.deepEqual(r.resolver.resolve(r.owner,'document').map(f=>f.uploadId),[b.uploadId]);
 assert.deepEqual(r.resolver.read(r.owner,b.uploadId),pdf);assert.throws(()=>r.resolver.read(r.owner,'outside'),/outside-manifest/);
 const packet=await call(adapter,'input_read',{datasetId:a.blob.datasetId,sourceId:'file'});assert.equal(packet.text,text.toString('utf8'));
 assert.deepEqual((await call(adapter,'input_catalog')).datasets.map(d=>d.datasetId),[a.blob.datasetId]);
 assert.equal(adapter.index().documents[0].validation,undefined);assert.equal(adapter.index().documents[0].parserValidated,undefined);assert.equal(adapter.index().files.length,1);
 const reordered={...r.owner,manifest:{items:[...r.owner.manifest.items].reverse(),hash:r.owner.manifest.hash}};assert.throws(()=>r.resolver.resolve(reordered,'text'));
 const filtered={...r.owner,manifest:{items:[r.owner.manifest.items[1]],hash:createHash('sha256').update(JSON.stringify([r.owner.manifest.items[1]])).digest('hex')}};
 assert.throws(()=>r.resolver.resolve(filtered,'text'),/owner-changed/);
 assert.throws(()=>new AcceptedInputResolver({provider:f.store.forMain(),workId:'work',project:{id:'different',profileHash:project.profileHash}}).verify(r.owner),/project/);
 assert.throws(()=>r.resolver.verify({...r.owner,messageHash:digest('different')}),/owner-changed/);
});
test('PDF binary >4MiB is exact across retry/reopen and never enters text Knowledge',t=>{
 const f=fixture(t),file=f.upload('pdf','original.pdf',pdf);assert.equal(file.byteLength,pdf.length);assert.deepEqual(f.upload('pdf','original.pdf',pdf),file);
 assert.equal(f.store.base.datasets().length,0);assert.equal(file.blob.kind,'document');assert.equal(file.blob.policyHash,f.store.documentIdentity);
 const input=f.submit([file]),accepted=input.attachmentManifest.items[0];assert.deepEqual(f.store.forMain().read(accepted),pdf);
 const identity=f.store.documentIdentity;f.reopen();assert.equal(f.store.documentIdentity,identity);assert.deepEqual(f.store.forMain().read(accepted),pdf);
 assert.equal(f.store.preview('chat',file.uploadId,file.sha256,2).parserValidated,false);
});
test('PDF orphan after lost Inbox draft write remains unadmitted and exact retry recovers',t=>{
 const f=fixture(t),db=new DatabaseSync(f.inboxFile);db.exec("CREATE TRIGGER fail_draft BEFORE INSERT ON inbox_file_drafts BEGIN SELECT RAISE(ABORT,'fixture'); END;");
 try{assert.throws(()=>f.upload('orphan','paper.pdf',pdf),/storage-failure/);assert.equal(f.inbox.listFileDrafts('chat').length,0);
  assert.throws(()=>f.upload('orphan','other.pdf',pdf),/collision/i);db.exec('DROP TRIGGER fail_draft');
 }finally{db.close();}
 const file=f.upload('orphan','paper.pdf',pdf),input=f.submit([file]);assert.deepEqual(f.store.forMain().read(input.attachmentManifest.items[0]),pdf);
});
test('no document config, drafts, wrong work/project/policy, changed kind and forged manifest fail closed',t=>{
 const f=fixture(t,false);assert.throws(()=>f.upload('pdf','paper.pdf',pdf),/unsupported/);
 const withDocs=new InputFileStore({directory:f.root,workId:'work',inbox:f.inbox,policy,documentPolicy});
 try{const doc=withDocs.upload('chat','pdf',envelope('paper.pdf',pdf));assert.throws(()=>withDocs.forMain().read(doc),/unavailable/);
  const input=f.submit([doc]),accepted=input.attachmentManifest.items[0];assert.throws(()=>f.store.forMain().read(accepted),/provider-unavailable/);
  assert.throws(()=>withDocs.forMain().read({...accepted,project:{id:'other',profileHash:project.profileHash}}),/unavailable/);
  assert.throws(()=>withDocs.forMain().read({...accepted,blob:{...accepted.blob,policyHash:'0'.repeat(64)}}),/unavailable/);
  const raw='%PDF-1.7\n',a=withDocs.upload('chat','same',envelope('source.txt',Buffer.from(raw)));
  assert.throws(()=>withDocs.upload('chat','same',envelope('source.pdf',Buffer.from(raw))),/draft-conflict/);assert.equal(f.inbox.fileDraft('chat',a.uploadId).blob.kind,undefined);
  const resolver=new AcceptedInputResolver({provider:f.store.forMain(),workId:'work',project});assert.throws(()=>resolver.owner(withDocs.forMain().request(input.id)),/provider-unavailable/);
  assert.throws(()=>withDocs.upload('other','x',envelope('paper.pdf',pdf)),/work-mismatch/);
 }finally{withDocs.close();}
});
test('a stored PDF stays readable after the document size limit changes',t=>{
 const f=fixture(t,false);
 const before=new InputFileStore({directory:f.root,workId:'work',inbox:f.inbox,policy,documentPolicy});
 let input,accepted;
 try{const doc=before.upload('chat','pdf',envelope('paper.pdf',pdf));input=f.submit([doc]);accepted=input.attachmentManifest.items[0];
  assert.deepEqual(before.forMain().read(accepted),pdf);}finally{before.close();}
 const after=new InputFileStore({directory:f.root,workId:'work',inbox:f.inbox,policy,documentPolicy:{maxBytes:16*1024*1024}});
 try{assert.deepEqual(after.forMain().read(accepted),pdf);
  const resolver=new AcceptedInputResolver({provider:after.forMain(),workId:'work',project});
  assert.doesNotThrow(()=>resolver.owner(after.forMain().request(input.id)));}finally{after.close();}
});
test('corrupt mixed document invalidates text access, original manifest, and phase validity',async t=>{
 const f=fixture(t),a=f.upload('text','text.txt',text),b=f.upload('pdf','paper.pdf',pdf),input=f.submit([a,b]),{adapter}=f.start(input);
 const profile=documentInputProfile({directory:f.root,workId:'work',policy:documentPolicy}),blobRoot=join(profile.storeDirectory,profile.projectId,'blobs'),files=fs.readdirSync(blobRoot);assert.equal(files.length,1);
 fs.writeFileSync(join(blobRoot,files[0]),Buffer.from('corrupt'));assert.equal(adapter.valid(1),false);
 await assert.rejects(call(adapter,'input_read',{datasetId:a.blob.datasetId,sourceId:'file'}),/unavailable|not-readable|admission|changed/);
 const r=owner(f,input);assert.throws(()=>r.resolver.resolve(r.owner,'text'),/unavailable/);
 assert.throws(()=>adapter.index(),/unavailable/);
});
test('unknown document variants or filtered manifest corruption cannot be accepted',t=>{
 const f=fixture(t),file=f.upload('text','source.txt',text),input=f.submit([file]);
 assert.throws(()=>f.inbox.registerFileDraft({conversationId:'chat',clientUploadId:'fake',name:'paper.pdf',format:'.pdf',observedMediaType:null,
  sha256:file.sha256,byteLength:file.byteLength,blob:{kind:'unknown',id:'fake',version:1,hash:file.sha256,policyHash:'a'.repeat(64)}}),/invalid/);
 let accessed=0;const accessor={id:'fake',version:1,hash:file.sha256,policyHash:'a'.repeat(64)};
 Object.defineProperty(accessor,'kind',{enumerable:true,get(){accessed++;return 'document';}});
 assert.throws(()=>f.inbox.registerFileDraft({conversationId:'chat',clientUploadId:'accessor',name:'paper.pdf',format:'.pdf',observedMediaType:null,
  sha256:file.sha256,byteLength:file.byteLength,blob:accessor}),/invalid/);assert.equal(accessed,0);
 const malformed={...input.attachmentManifest,items:[{...input.attachmentManifest.items[0],blob:{kind:'document',id:'fake',version:2,hash:file.sha256,policyHash:'a'.repeat(64)}}]};
 malformed.hash=createHash('sha256').update(JSON.stringify(malformed.items)).digest('hex');assert.throws(()=>assertInboxAttachmentManifest(malformed));
});

test('mixed manifest validation rejects accessors before serialization or source-provider calls',t=>{
 const f=fixture(t),file=f.upload('text','source.txt',text),input=f.submit([file]);let accessed=0;
 const badFile={...input.attachmentManifest.items[0]};
 Object.defineProperty(badFile,'name',{enumerable:true,get(){accessed++;return 'source.txt';}});
 assert.throws(()=>assertInboxAttachmentManifest({hash:input.attachmentManifest.hash,items:[badFile]}));
 assert.equal(accessed,0);
 const badItems=[];Object.defineProperty(badItems,'0',{enumerable:true,get(){accessed++;return input.attachmentManifest.items[0];}});
 assert.throws(()=>assertInboxAttachmentManifest({hash:input.attachmentManifest.hash,items:badItems}));assert.equal(accessed,0);
 const hook=[input.attachmentManifest.items[0]];hook.toJSON=()=>{accessed++;return [];};
 assert.throws(()=>assertInboxAttachmentManifest({hash:input.attachmentManifest.hash,items:hook}));assert.equal(accessed,0);
});
test('document withdrawal preserves original bytes and proof recovery without re-inclusion',t=>{
 const f=fixture(t),file=f.upload('pdf','paper.pdf',pdf),input=f.submit([file]),accepted=input.attachmentManifest.items[0],current=f.inbox.fileDraft('chat',file.uploadId);
 const intent=f.inbox.beginFileWithdrawal('chat',file.uploadId,current.revision,'withdraw-document');
 const proof=f.authority.fenceInputWithdrawal(f.binding,{operationId:intent.operationId,uploadId:file.uploadId,sha256:file.sha256});
 f.store.withdraw(accepted,intent.operationId);f.store.withdraw(accepted,intent.operationId);
 f.inbox.completeFileWithdrawal(intent.operationId,{transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision});
 assert.equal(f.store.forMain().available(accepted),false);assert.equal(f.store.forMain().withdrawal(accepted).sha256,file.sha256);
 assert.throws(()=>f.store.forMain().read(accepted),/unavailable/);assert.throws(()=>f.upload('pdf','paper.pdf',pdf),/withdrawn/);
 const profile=documentInputProfile({directory:f.root,workId:'work',policy:documentPolicy}),blobs=join(profile.storeDirectory,profile.projectId,'blobs');assert.deepEqual(fs.readFileSync(join(blobs,fs.readdirSync(blobs)[0])),pdf);
 f.reopen();assert.equal(f.store.forMain().withdrawal(accepted).operationId,intent.operationId);assert.throws(()=>f.store.forMain().read(accepted),/unavailable/);
});
