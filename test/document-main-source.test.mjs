import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join,resolve,relative,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {InputFileTools} from '../src/runtime/knowledge/input-file-tools.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
const project={id:'docs',profileHash:'a'.repeat(64)},pdf=Buffer.from('%PDF-1.7\n\0\xffORIGINAL\r\n','latin1');
function fixture(t){
 const temp=fs.realpathSync(tmpdir()),root=fs.realpathSync(fs.mkdtempSync(join(temp,'mira-main-source-')));
 const inbox=new ServiceInbox(join(root,'inbox.sqlite'));inbox.registerConversation('actual-ui','work',project);
 const authority=new WorkAuthority(join(root,'authority.sqlite'));authority.create('work');
 const journal=new MainJournal(join(root,'main.sqlite'),{id:'source',provider:'faux',model:'faux',maxCalls:1,expiresAt:Date.now()+600000});
 const store=new InputFileStore({directory:root,workId:'work',inbox,policy:{maxBytes:65536,allowedExtensions:['.txt']},documentPolicy:{maxBytes:65536}});
 let active,binding={workId:'work',revision:1};const base=store.forMain();
 const tools=(provider=base,extra={})=>{const current=binding;return new InputFileTools({provider,directory:root,binding:current,project,journal,
  guard:()=>{throw Error('aggregate-guard-must-not-recurse');},bindingGuard:()=>authority.assertCurrent(current),currentRequest:()=>active,...extra});};
 t.after(()=>{store.close();inbox.close();journal.close();authority.close();const actual=fs.realpathSync(root),r=relative(temp,actual);
  assert.equal(resolve(root),actual);assert.ok(r&&!r.startsWith('..')&&!isAbsolute(r));fs.rmSync(actual,{recursive:true,force:true});});
 const upload=(id,name,bytes=pdf)=>store.upload('actual-ui',id,{name,dataBase64:bytes.toString('base64')});
 const submit=(files,id='root')=>{const input=inbox.submit({conversationId:'actual-ui',clientRequestId:id,binding,message:'Read exact original sources',attachments:files.map(f=>({uploadId:f.uploadId,sha256:f.sha256}))});active=input.id;return input;};
 let claim;
 const admit=input=>{claim=inbox.claimNext('executor');const adapter=tools();adapter.admit(input.id,binding.revision,input.message,{requestId:active,revision:binding.revision,message:input.message});return adapter;};
 const spec=(adapter,input,file)=>({binding:{...binding},owner:adapter.documentSource(input.id,file.uploadId).owner,rawSha256:file.sha256,kind:'convert',originalPages:[1],
  options:{},toolHash:'b'.repeat(64),profileHash:'c'.repeat(64),environmentHash:'d'.repeat(64),cacheHash:'e'.repeat(64),attempt:1,retryOf:null});
 return {root,inbox,authority,journal,store,base,tools,upload,submit,admit,spec,setActive:id=>active=id,finish:()=>inbox.settle(claim,{state:'answered',message:'Done',evidence:[]}),
  rotate(){authority.amendContext('work',binding.revision,'correction');binding={workId:'work',revision:binding.revision+1};active='new-main-phase';return tools();}};
}
test('current admitted PDF returns exact original host bytes and bounded redacted source metadata',t=>{
 const f=fixture(t),file=f.upload('pdf','sensitive filename.pdf'),input=f.submit([file]),adapter=f.admit(input),spec=f.spec(adapter,input,file);
 const source=adapter.documentSources()[0];assert.equal(source.owner.conversation,'actual-ui');assert.equal(source.owner.projectId,project.id);
 assert.notEqual(source.owner.projectId,f.base.projectId);assert.equal(source.owner.inputIdentity,f.base.identity);
 assert.equal(source.owner.documentIdentity,f.base.documentIdentity);assert.deepEqual(Object.keys(source).sort(),['byteLength','owner','sha256']);
 assert.deepEqual(adapter.readDocumentSource(spec),{name:file.name,sha256:file.sha256,bytes:pdf});assert.equal(adapter.documentSourceGuard(spec),undefined);
 assert.throws(()=>adapter.documentSources(0,21),/invalid-document-source-query/);
});
test('drafts and accepted but unadmitted roots never grant document access',t=>{
 const f=fixture(t),file=f.upload('draft','paper.pdf');f.setActive('main');assert.throws(()=>f.tools().documentSources(),/context-not-admitted/);
 const input=f.submit([file]);assert.throws(()=>f.tools().documentSources(),/context-not-admitted/);assert.throws(()=>f.tools().documentSource(input.id,file.uploadId),/not-admitted/);
 const adapter=f.admit(input),spec=f.spec(adapter,input,file);assert.throws(()=>adapter.documentSourceGuard({...spec,owner:{...spec.owner,kind:'draft'}}),/not-accepted/);
 f.setActive(undefined);assert.throws(()=>adapter.readDocumentSource(spec),/current-request-required/);
});
test('full mixed manifest bytes are verified before PDF selection',t=>{
 const f=fixture(t),text=f.upload('text','text.txt',Buffer.from('valid text')),file=f.upload('pdf','paper.pdf'),input=f.submit([text,file]),adapter=f.admit(input),spec=f.spec(adapter,input,file);
 const corrupt=f.tools({...f.base,read:item=>item.uploadId===text.uploadId?Buffer.from('corruption'):f.base.read(item)});
 for(const action of [()=>corrupt.documentSources(),()=>corrupt.documentSource(input.id,file.uploadId),()=>corrupt.documentSourceGuard(spec),()=>corrupt.readDocumentSource(spec)])
  assert.throws(action,/byte-identity-conflict/);
});
test('correction requires explicit phase inheritance; original binding and current operation binding remain distinct',t=>{
 const f=fixture(t),file=f.upload('pdf','paper.pdf'),input=f.submit([file]),first=f.admit(input),old=f.spec(first,input,file);
 f.finish();f.rotate();const currentInput=f.submit([],'corrected-empty'),next=f.admit(currentInput);
 assert.deepEqual(next.documentSources(),[]);assert.throws(()=>next.readDocumentSource({...old,binding:{workId:'work',revision:2}}),/not-admitted/);
 next.inherit([1]);const current={...old,binding:{workId:'work',revision:2}};assert.deepEqual(next.readDocumentSource(current).bytes,pdf);
 assert.equal(f.base.request(input.id).binding.revision,1);assert.throws(()=>next.documentSourceGuard(old),/binding-mismatch/);
 assert.throws(()=>first.documentSourceGuard(old),/stale|revision|current/);
});
test('every operation owner/source/current binding identity is pinned',t=>{
 const f=fixture(t),file=f.upload('pdf','paper.pdf'),input=f.submit([file]),adapter=f.admit(input),spec=f.spec(adapter,input,file);
 for(const [field,value] of Object.entries({conversation:'provider-execution-id',projectId:'wrong',projectProfileHash:'f'.repeat(64),rootRequestId:'wrong-root',uploadId:'wrong-upload',
  manifestHash:'f'.repeat(64),inputIdentity:'f'.repeat(64),documentIdentity:'f'.repeat(64)}))
  assert.throws(()=>adapter.documentSourceGuard({...spec,owner:{...spec.owner,[field]:value}}),/identity-mismatch|not-admitted|unavailable/);
 assert.throws(()=>adapter.documentSourceGuard({...spec,rawSha256:'f'.repeat(64)}),/identity-mismatch/);
 assert.throws(()=>adapter.documentSourceGuard({...spec,binding:{workId:'wrong',revision:1}}),/binding-mismatch/);
});
test('changed original root binding, message, manifest, provider identities and queued roots fail closed',t=>{
 const f=fixture(t),file=f.upload('pdf','paper.pdf'),input=f.submit([file]),adapter=f.admit(input),spec=f.spec(adapter,input,file);
 const original=f.base.request(input.id);
 for(const changed of [{...original,binding:{workId:'work',revision:2}},{...original,message:'changed'},
  {...original,manifest:{...original.manifest,hash:'f'.repeat(64)}},{...original,state:'queued'}]){
  const altered=f.tools({...f.base,request:()=>changed});assert.throws(()=>altered.readDocumentSource(spec),/owner-changed|root-not-started|context-changed|corrupt-inbox-attachment-manifest/);
 }
 assert.throws(()=>f.tools({...f.base,identity:'f'.repeat(64)}).documentSources(),/owner-changed|context-changed/);
 assert.throws(()=>f.tools({...f.base,documentIdentity:'f'.repeat(64)}).documentSources(),/provider-changed|context-changed/);
 assert.throws(()=>f.tools(f.base,{project:{id:project.id,profileHash:'f'.repeat(64)}}).documentSources(),/project-mismatch|context-unavailable/);
});
test('pending PDF withdrawal blocks source guard and reads before proof completion',t=>{
 const f=fixture(t),file=f.upload('pdf','paper.pdf'),input=f.submit([file]),adapter=f.admit(input),spec=f.spec(adapter,input,file);
 const current=f.inbox.fileDraft('actual-ui',file.uploadId);f.inbox.beginFileWithdrawal('actual-ui',file.uploadId,current.revision,'withdraw-pdf');
 assert.throws(()=>adapter.documentSources(),/unavailable/);assert.throws(()=>adapter.readDocumentSource(spec),/unavailable/);
});
test('completed withdrawal can admit remaining mixed sources but never the withdrawn PDF',t=>{
 const f=fixture(t),text=f.upload('text','text.txt',Buffer.from('remaining')),file=f.upload('pdf','paper.pdf'),input=f.submit([text,file]),first=f.admit(input),old=f.spec(first,input,file);
 f.finish();const current=f.inbox.fileDraft('actual-ui',file.uploadId),intent=f.inbox.beginFileWithdrawal('actual-ui',file.uploadId,current.revision,'completed-withdraw');
 const binding={workId:'work',revision:2},proof=f.authority.fenceInputWithdrawal({workId:'work',revision:1},{operationId:intent.operationId,uploadId:file.uploadId,sha256:file.sha256});
 f.store.withdraw(input.attachmentManifest.items[1],intent.operationId);
 f.inbox.completeFileWithdrawal(intent.operationId,{transitionId:proof.transitionId,fromRevision:proof.fromRevision,toRevision:proof.toRevision});
 f.setActive('replacement-main');const next=f.tools(f.base,{binding,bindingGuard:()=>f.authority.assertCurrent(binding),withdrawalValid:(_file,p,revision)=>revision===2&&p.transitionId===proof.transitionId});
 next.admit(input.id,1,input.message,{requestId:'replacement-main',revision:2,message:'Continue with remaining source'});
 assert.deepEqual(next.documentSources(),[]);assert.throws(()=>next.readDocumentSource({...old,binding}),/unavailable/);
});
test('explicit root selection distinguishes repeated roots and refuses foreign uploads',t=>{
 const f=fixture(t),one=f.upload('one','one.pdf'),first=f.submit([one]),adapter=f.admit(first);
 // A second admitted phase may be added by the trusted host after settling the first.
 f.finish();
 const two=f.upload('two','two.pdf'),second=f.submit([two],'second');f.admit(second);
 assert.deepEqual(new Set(adapter.documentSources().map(s=>s.owner.rootRequestId)),new Set([first.id,second.id]));
 assert.equal(adapter.documentSource(second.id,two.uploadId).owner.rootRequestId,second.id);
 assert.throws(()=>adapter.documentSource(first.id,two.uploadId),/unavailable/);
});
function historicalWithEmptyCurrent(t){
 const f=fixture(t),file=f.upload('old','old.pdf'),second=f.upload('other-pdf','other.pdf'),old=f.submit([file,second]),first=f.admit(old),spec=f.spec(first,old,file);
 f.finish();f.rotate();const current=f.submit([],'actual-empty-current'),next=f.admit(current);
 return {f,file,second,old,current,next,spec:{...spec,binding:{workId:'work',revision:2}}};
}
test('document-only request context admits real empty current root and exact historical selection without rewriting owners',t=>{
 const {f,file,second,old,current,next,spec}=historicalWithEmptyCurrent(t),ownerBefore=JSON.stringify(f.journal.get('file-input-owner:work:'+old.id)),
  contextBefore=JSON.stringify(f.journal.get('file-input-context-phase:work:2:'+current.id));
 assert.equal(f.base.request(current.id),undefined);assert.equal(f.base.requestContext(current.id).conversation,'actual-ui');
 assert.deepEqual(next.documentSources(),[]);assert.throws(()=>next.readDocumentSource(spec),/not-admitted/);
 const selected=next.selectDocumentSource(old.id,file.uploadId);assert.equal(selected.owner.rootRequestId,old.id);
 assert.deepEqual(next.readDocumentSource(spec).bytes,pdf);assert.equal(next.documentSources().length,1);
 assert.throws(()=>next.documentSource(old.id,second.uploadId),/unavailable/);
 assert.equal(JSON.stringify(f.journal.get('file-input-owner:work:'+old.id)),ownerBefore);
 assert.equal(JSON.stringify(f.journal.get('file-input-context-phase:work:2:'+current.id)),contextBefore);
 assert.equal(next.valid(2),true);next.assertInput(current.id,current.message);assert.throws(()=>next.assertInput(current.id,'forged phase text'),/phase-conflict/);
 // Reopen reconstructs host guards from durable receipts; it creates no effects.
 const reopened=f.tools();assert.deepEqual(reopened.readDocumentSource(spec).bytes,pdf);
 f.setActive('another-phase');assert.throws(()=>reopened.documentSources(),/context-not-admitted/);assert.throws(()=>reopened.readDocumentSource(spec),/context-not-admitted/);
});
test('historical selection needs an admitted actual current root, not a currentRequest string or missing context callback',t=>{
 const {f,file,old,current}=historicalWithEmptyCurrent(t);
 f.setActive('not-an-inbox-root');assert.throws(()=>f.tools().selectDocumentSource(old.id,file.uploadId),/context-not-admitted/);
 const fresh=f.inbox.submit({conversationId:'actual-ui',clientRequestId:'unadmitted-empty',binding:{workId:'work',revision:2},message:'new empty'});
 f.setActive(fresh.id);assert.throws(()=>f.tools().selectDocumentSource(old.id,file.uploadId),/context-not-admitted/);
 f.setActive(current.id);assert.throws(()=>f.tools({...f.base,requestContext:undefined}).selectDocumentSource(old.id,file.uploadId),/context-unavailable/);
});
test('Inbox forbids another UI for the same work and source selection rejects a faulty UI context callback',t=>{
 const {f,file,old,current}=historicalWithEmptyCurrent(t);
 assert.throws(()=>f.inbox.registerConversation('other-ui','work',project),/conversation-binding-conflict/);
 const context=f.base.requestContext(current.id),altered=f.tools({...f.base,requestContext:id=>id===current.id?{...context,conversation:'other-ui'}:f.base.requestContext(id)});
 assert.throws(()=>altered.selectDocumentSource(old.id,file.uploadId),/context-changed/);
});
test('selection and subsequent guards reverify actual current context identity and immutable phase pins',t=>{
 const {f,file,old,current,next,spec}=historicalWithEmptyCurrent(t),context=f.base.requestContext(current.id);
 next.selectDocumentSource(old.id,file.uploadId);
 for(const change of [{conversation:'forged-ui'},{binding:{workId:'work',revision:1}},{message:'forged message'},
  {project:{id:'other',profileHash:project.profileHash}},{project:{...project,profileHash:'f'.repeat(64)}},{state:'queued'}]){
  const altered=f.tools({...f.base,requestContext:id=>id===current.id?{...context,...change}:f.base.requestContext(id)});
  assert.throws(()=>altered.selectDocumentSource(old.id,file.uploadId),/context/);
  assert.throws(()=>altered.readDocumentSource(spec),/context/);assert.equal(altered.valid(2),false);
 }
 const key='file-input-context-phase:work:2:'+current.id,saved=f.journal.get(key);f.journal.put(key,{...saved,messageHash:'f'.repeat(64)});
 assert.throws(()=>next.readDocumentSource(spec),/selection-changed|context-phase-changed/);assert.equal(next.valid(2),false);
});
test('source selection rejects corrupt old mixed bytes, changed original root and withdrawal',t=>{
 const f=fixture(t),text=f.upload('old-text','old.txt',Buffer.from('original text')),file=f.upload('old-pdf','old.pdf'),old=f.submit([text,file]),first=f.admit(old);
 const spec=f.spec(first,old,file);f.finish();f.rotate();const current=f.submit([],'empty');f.admit(current);
 const corrupt=f.tools({...f.base,read:item=>item.uploadId===text.uploadId?Buffer.from('corrupt'):f.base.read(item)});
 assert.throws(()=>corrupt.selectDocumentSource(old.id,file.uploadId),/byte-identity-conflict/);
 const original=f.base.request(old.id),stale=f.tools({...f.base,request:id=>id===old.id?{...original,binding:{workId:'work',revision:2}}:f.base.request(id)});
 assert.throws(()=>stale.selectDocumentSource(old.id,file.uploadId),/owner-changed/);
 const next=f.tools();next.selectDocumentSource(old.id,file.uploadId);
 const accepted=f.inbox.fileDraft('actual-ui',file.uploadId);f.inbox.beginFileWithdrawal('actual-ui',file.uploadId,accepted.revision,'selection-withdraw');
 assert.throws(()=>next.selectDocumentSource(old.id,file.uploadId),/unavailable/);
 assert.throws(()=>next.readDocumentSource({...spec,binding:{workId:'work',revision:2}}),/unavailable/);assert.equal(next.valid(2),false);
});
test('selection verifies full current root manifest before historical source admission',t=>{
 const f=fixture(t),file=f.upload('old','old.pdf'),old=f.submit([file]);f.admit(old);f.finish();f.rotate();
 const text=f.upload('current-text','current.txt',Buffer.from('current source')),current=f.submit([text],'current-text-root');f.admit(current);
 const corrupt=f.tools({...f.base,read:item=>item.uploadId===text.uploadId?Buffer.from('bad'):f.base.read(item)});
 assert.throws(()=>corrupt.selectDocumentSource(old.id,file.uploadId),/byte-identity-conflict/);
 const actual=f.base.request(current.id),forged=f.tools({...f.base,request:id=>id===current.id?{...actual,manifest:{...actual.manifest,hash:'f'.repeat(64)}}:f.base.request(id)});
 assert.throws(()=>forged.selectDocumentSource(old.id,file.uploadId),/owner-changed|corrupt-inbox-attachment-manifest/);
});
test('empty terminal root retains its original context receipt and document context opt-in leaves legacy provider shape unchanged',t=>{
 const {f,current,next}=historicalWithEmptyCurrent(t),before=JSON.stringify(f.journal.get('file-input-context-owner:work:'+current.id));f.finish();
 const reopened=f.tools();reopened.admit(current.id,2,current.message,{requestId:current.id,revision:2,message:current.message});
 assert.equal(JSON.stringify(f.journal.get('file-input-context-owner:work:'+current.id)),before);assert.equal(reopened.valid(2),true);
 const legacy=new InputFileStore({directory:f.root,workId:'work',inbox:f.inbox,policy:{maxBytes:65536,allowedExtensions:['.txt']}});
 assert.equal(Object.hasOwn(legacy.forMain(),'requestContext'),false);assert.equal(Object.hasOwn(legacy.forMain(),'documentIdentity'),false);legacy.close();
});
test('explicit selection survives a genuine next empty request in the same revision until withdrawal',t=>{
 const {f,file,old,current,next,spec}=historicalWithEmptyCurrent(t);next.selectDocumentSource(old.id,file.uploadId);f.finish();
 const selecting=JSON.stringify(f.journal.get('file-input-context-phase:work:2:'+current.id));
 const newCurrent=f.submit([],'next-same-revision'),later=f.admit(newCurrent);
 assert.equal(later.valid(2),true);assert.equal(later.documentSources()[0].owner.rootRequestId,old.id);
 assert.deepEqual(later.readDocumentSource(spec).bytes,pdf);assert.equal(JSON.stringify(f.journal.get('file-input-context-phase:work:2:'+current.id)),selecting);
 f.setActive('forged-current-request');assert.throws(()=>later.readDocumentSource(spec),/context-not-admitted/);
 f.setActive(newCurrent.id);const accepted=f.inbox.fileDraft('actual-ui',file.uploadId);f.inbox.beginFileWithdrawal('actual-ui',file.uploadId,accepted.revision,'later-withdraw');
 assert.equal(later.valid(2),false);assert.throws(()=>later.readDocumentSource(spec),/unavailable/);
});
