import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {InputFileTools} from '../src/runtime/knowledge/input-file-tools.ts';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
const original=Buffer.from('\uFEFF原始資料\r\nvalue 42\r\n'),policy={maxBytes:65536,allowedExtensions:['.md','.txt','.ts']};
const envelope=(name='資料.md',bytes=original)=>({name,dataBase64:bytes.toString('base64'),mediaType:''});
function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-input-store-')),file=join(root,'service.sqlite');
 const inbox=new ServiceInbox(file);inbox.registerConversation('chat','work');inbox.registerConversation('other','other-work');
 const authority=new WorkAuthority(join(root,'work.sqlite'));authority.create('work');const binding={workId:'work',revision:1};
 const grant={id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+120000,maxCalls:8},journal=new MainJournal(join(root,'main.sqlite'),grant);
 const store=new InputFileStore({directory:root,workId:'work',inbox,policy});
 const tools=(provider=store.forMain(),current=binding)=>new InputFileTools({provider,directory:root,binding:current,journal,guard:()=>authority.assertCurrent(current),bindingGuard:()=>authority.assertCurrent(current),currentRequest:()=> 'one'});
 t.after(()=>{inbox.close();journal.close();authority.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-input-store-'));rmSync(root,{recursive:true,force:true});});
 return {root,file,inbox,store,tools,journal,authority,binding,grant,
  submit(name,file){return inbox.submit({conversationId:'chat',clientRequestId:name,binding,message:'Use '+name,attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});}};
}
async function call(adapter,name,args){const tool=adapter.extension().tools.find(tool=>tool.name===name);assert.ok(tool);
 return JSON.parse((await tool.execute(args,{conversationId:'fixture',taskId:'read'},{abortSignal:new AbortController().signal})).output[0].text);}
test('upload owns exact bytes once in Knowledge, retries freeze metadata and drafts stay invisible',async t=>{
 const f=fixture(t),file=f.store.upload('chat','upload',envelope()),adapter=f.tools();
 assert.equal(file.status,'draft');assert.deepEqual(f.store.base.readSourceBytes(file.blob),original);assert.deepEqual(f.store.upload('chat','upload',envelope()),file);
 assert.equal(f.store.base.datasets().length,1);assert.equal(f.store.base.metadata(file.blob.datasetId).length,1);
 assert.deepEqual((await call(adapter,'input_catalog',{})).datasets,[]);assert.deepEqual((await call(adapter,'input_list',{datasetId:file.blob.datasetId})).sources,[]);
});
test('a lost Inbox write leaves an invisible orphan; exact retry recovers without replacing bytes',async t=>{
 const f=fixture(t),db=new DatabaseSync(f.file);db.exec("CREATE TRIGGER fail_draft BEFORE INSERT ON inbox_file_drafts BEGIN SELECT RAISE(ABORT,'PRIVATE SQL'); END;");
 assert.throws(()=>f.store.upload('chat','orphan',envelope()),/^Error: inbox-storage-failure$/);assert.equal(f.inbox.listFileDrafts('chat').length,0);assert.equal(f.store.base.datasets().length,1);
 assert.throws(()=>f.store.upload('chat','orphan',envelope('different.md')),/file-draft-conflict/);db.exec('DROP TRIGGER fail_draft');db.close();
 const recovered=f.store.upload('chat','orphan',envelope());assert.equal(recovered.status,'draft');assert.deepEqual(f.store.base.readSourceBytes(recovered.blob),original);assert.equal(f.store.base.datasets().length,1);
});
test('provider refuses cross-work access, forged metadata, unsupported bytes and old upload identity',t=>{
 const f=fixture(t),file=f.store.upload('chat','one',envelope());assert.throws(()=>f.store.upload('other','one',envelope()),/work-mismatch/);
 assert.throws(()=>f.store.upload('chat','one',envelope('資料.md',Buffer.from('different'))),/file-draft-conflict/);
 assert.throws(()=>f.store.upload('chat','bad',{name:'secret.pdf',dataBase64:original.toString('base64')}),/unsupported/);
 assert.throws(()=>f.store.forMain().read(file),/unavailable/);const accepted=f.submit('one',file).attachmentManifest.items[0];assert.deepEqual(f.store.forMain().read(accepted),original);
 assert.throws(()=>f.store.forMain().read({...accepted,name:'forged.md'}),/unavailable/);
 const other=f.inbox.submit({conversationId:'other',clientRequestId:'one',binding:{workId:'other-work',revision:1},message:'other'});
 assert.throws(()=>f.store.forMain().request(other.id),/work-mismatch/);
});
test('only the started accepted input is admitted; immutable phase and byte references survive reopens',async t=>{
 const f=fixture(t),file=f.store.upload('chat','one',envelope()),draft=f.store.upload('chat','draft',envelope('draft.txt',Buffer.from('DRAFT SECRET'))),input=f.submit('one',file);
 let adapter=f.tools();assert.throws(()=>adapter.admit(input.id,1,input.message,{requestId:input.id,revision:1,message:input.message}),/not-started/);
 const claim=f.inbox.claimNext('executor');adapter.admit(input.id,1,input.message,{requestId:input.id,revision:1,message:input.message});
 const packet=await call(adapter,'input_read',{datasetId:file.blob.datasetId,sourceId:'file',offset:0,chars:16000});assert.equal(packet.text,original.toString('utf8'));assert.equal(packet.hash,file.sha256);
 assert.deepEqual((await call(adapter,'input_catalog',{})).datasets.map(d=>d.datasetId),[file.blob.datasetId]);
 await assert.rejects(call(adapter,'input_read',{datasetId:draft.blob.datasetId,sourceId:'file'}),/not-readable|outside|unavailable/);
 assert.throws(()=>adapter.admit(input.id,1,'changed',{requestId:input.id,revision:1,message:'changed'}),/owner-changed/);
 adapter.evidence(packet.receiptId);f.inbox.settle(claim,{state:'answered',message:'fixture done',evidence:[packet.receiptId]});adapter=f.tools();assert.equal(adapter.valid(1),true);adapter.evidence(packet.receiptId);
 f.store.base.withdraw(file.blob.datasetId,'file','explicit fixture withdrawal');assert.equal(adapter.valid(1),false);assert.throws(()=>adapter.evidence(packet.receiptId),/stale/);
 assert.throws(()=>f.store.upload('chat','one',envelope()),/file-draft-conflict/);
});
test('manifest dependencies carry into a fresh context even when only file metadata was read',t=>{
 const f=fixture(t),file=f.store.upload('chat','one',envelope()),input=f.submit('one',file);f.inbox.claimNext('executor');
 f.tools().admit(input.id,1,input.message,{requestId:input.id,revision:1,message:input.message});f.authority.amendContext('work',1,'input-context');
 const next=f.tools(f.store.forMain(),{workId:'work',revision:2});next.inherit([1]);assert.equal(next.valid(2),true);
 f.store.base.withdraw(file.blob.datasetId,'file','withdraw after rotation');assert.equal(next.valid(2),false);
});
test('a faulty host provider cannot label mismatching bytes with a pinned hash',t=>{
 const f=fixture(t),file=f.store.upload('chat','one',envelope()),input=f.submit('one',file);f.inbox.claimNext('executor');
 const adapter=f.tools({...f.store.forMain(),read:()=>Buffer.from('different')});assert.throws(()=>adapter.admit(input.id,1,input.message,{requestId:input.id,revision:1,message:input.message}),/byte-identity-conflict/);
 assert.equal(f.journal.entries('file-input-owner:work:').length,0);
});
