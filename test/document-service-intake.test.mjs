import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MainService} from '../src/runtime/main/main-service.ts';
import {inputFileProfile,documentInputProfile} from '../src/runtime/knowledge/input-file-store.ts';

const project={id:'documents',profileHash:'a'.repeat(64)},other={id:'text',profileHash:'b'.repeat(64)};
const policy={maxBytes:128,allowedExtensions:['.md','.txt']},documentPolicy={maxBytes:2048};
const pdf=Buffer.concat([Buffer.from('%PDF-1.7\n'),Buffer.from([0,255,128]),Buffer.from('PRIVATE BINARY MARKER')]);
const envelope=(bytes,name)=>({name,dataBase64:bytes.toString('base64')});
const selection=file=>({uploadId:file.uploadId,sha256:file.sha256});
// ENGINEERING service-boundary fixture: real Inbox and byte stores, deliberately
// no parser, model, provider authorization or claim of Mira/Docling autonomy.
function fixture(t,{mode='valid',documents=true}={}){
 const root=mkdtempSync(join(tmpdir(),'mira-doc-service-')),providers=new Map(),closed=[];
 let service;
 const options={inboxFile:join(root,'inbox.sqlite'),projects:[{...project,title:'PDF'},{...other,title:'Text'}],
  inputFiles:{directory:root,policy,...(documents?{documentPolicy,documentProjects:[project]}:{})},
  openWork:async(workId,input)=>{
   const provider=input.inputFiles;providers.set(workId,provider);
   return {binding:{workId,revision:1},inputFilesIdentity:provider.identity,
    documentInputIdentity:mode==='ignored'?undefined:mode==='wrong'?'c'.repeat(64):provider.documentIdentity,
    close:async()=>{closed.push(workId);}};
  }};
 const create=()=>{service=new MainService(options);service.inbox.registerConversation('doc','doc-work',project);
  service.inbox.registerConversation('text','text-work',other);service.inbox.registerConversation('base','base-work');
  service.inbox.registerConversation('old','old-work',{...project,profileHash:'e'.repeat(64)});};
 create();t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true});});
 return {root,providers,closed,options,get service(){return service;},
  upload:(chat,id,bytes=pdf,name=id+'.pdf')=>service.uploadFile(chat,id,envelope(bytes,name)),
  async reopen(){await service.close();create();}};
}

test('explicit document conversation preserves mixed byte owners, manifest order, metadata preview and restart identities',async t=>{
 const f=fixture(t),textBytes=Buffer.from('\uFEFFOriginal text\r\n'),text=await f.upload('doc','text',textBytes,'source.md'),file=await f.upload('doc','pdf');
 const provider=f.providers.get('doc-work'),textIdentity=inputFileProfile({directory:f.root,workId:'doc-work',policy}).identity;
 assert.equal(provider.identity,textIdentity);
 assert.equal(provider.documentIdentity,documentInputProfile({directory:f.root,workId:'doc-work',policy:documentPolicy}).identity);
 assert.equal('kind' in text.blob,false);assert.equal(file.blob.kind,'document');assert.equal(file.blob.policyHash,provider.documentIdentity);
 assert.deepEqual(file.project,project);assert.equal(f.service.inbox.list('doc-work').length,0);
 const preview=await f.service.previewFile('doc',file.uploadId,file.sha256,file.revision);
 assert.equal(preview.format,'.pdf');assert.equal(preview.validation,'header-only');assert.equal(preview.parserValidated,false);
 assert.equal('text' in preview,false);assert.doesNotMatch(JSON.stringify(preview),/PRIVATE BINARY MARKER|dataBase64/);
 const textPreview=await f.service.previewFile('doc',text.uploadId,text.sha256,text.revision);assert.equal(textPreview.text,textBytes.toString('utf8'));
 f.service.inbox.pauseWork('doc-work');
 const item=await f.service.submit('doc','mixed','doc-work','Read ordered attachments.',1,[selection(file),selection(text)]);
 assert.equal(item.state,'queued');assert.deepEqual(item.attachmentManifest.items.map(x=>x.uploadId),[file.uploadId,text.uploadId]);
 assert.deepEqual(provider.read(item.attachmentManifest.items[0]),pdf);assert.deepEqual(provider.read(item.attachmentManifest.items[1]),textBytes);
 const identities={identity:provider.identity,documentIdentity:provider.documentIdentity},manifest=structuredClone(item.attachmentManifest);
 await f.reopen();assert.deepEqual(f.service.inbox.get(item.id).attachmentManifest,manifest);
 assert.deepEqual(await f.upload('doc','pdf'),f.service.inbox.fileDraft('doc',file.uploadId));
 const reopened=f.providers.get('doc-work');assert.deepEqual({identity:reopened.identity,documentIdentity:reopened.documentIdentity},identities);
 assert.deepEqual(reopened.read(manifest.items[0]),pdf);
 const retry=await f.service.submit('doc','mixed','doc-work','Read ordered attachments.',1,[selection(file),selection(text)]);assert.equal(retry.id,item.id);
 await assert.rejects(f.service.submit('doc','mixed','doc-work','Read ordered attachments.',1,[selection(text),selection(file)]),/inbox-request-conflict/);
});

test('policy advertises documents separately and selected conversation alone raises body cap',async t=>{
 const f=fixture(t),textBody=Math.ceil(policy.maxBytes/3)*4+8192,docBody=Math.ceil(documentPolicy.maxBytes/3)*4+8192;
 const global=f.service.inputFilePolicy();assert.equal(global.format,'utf8-text');assert.equal(global.maxBytes,policy.maxBytes);
 assert.deepEqual(global.allowedExtensions,policy.allowedExtensions);assert.equal(global.maxBodyBytes,textBody);assert.deepEqual(global.documents.projects,[project]);
 assert.deepEqual(f.service.files('doc').policy,{enabled:true,format:'utf8-text',...policy,maxBodyBytes:docBody,
  documents:{format:'pdf',...documentPolicy,allowedExtensions:['.pdf'],maxBodyBytes:docBody}});
 for(const chat of ['text','base'])assert.deepEqual(f.service.files(chat).policy,{enabled:true,format:'utf8-text',...policy,maxBodyBytes:textBody});
 assert.throws(()=>f.service.inputFilePolicy('missing'),/conversation-not-found/);
});

test('base and other project reject PDF; caller metadata grants no scope',async t=>{
 const f=fixture(t);
 for(const chat of ['base','text']){
  await assert.rejects(f.upload(chat,'pdf'),/unsupported-input-file-format/);
  assert.deepEqual(f.service.inbox.listFileDrafts(chat),[]);assert.equal(f.providers.get(chat+'-work').documentIdentity,undefined);
  const text=await f.upload(chat,'text',Buffer.from('legacy'),'ok.txt');assert.equal(text.format,'.txt');
 }
 await assert.rejects(f.service.uploadFile('base','caller',{...envelope(pdf,'source.pdf'),project,documentPolicy}),/unsupported-input-file-format/);
 await assert.rejects(f.service.submit('base','wrong','doc-work','wrong target',1),/conversation-binding-conflict/);
});

for(const mode of ['ignored','wrong'])test(`factory ${mode} document capability rejects before drafting`,async t=>{
 const f=fixture(t,{mode});
 await assert.rejects(f.upload('doc','pdf'),/document-input-main-provider-mismatch/);
 assert.deepEqual(f.service.inbox.listFileDrafts('doc'),[]);assert.deepEqual(f.service.inbox.list('doc-work'),[]);assert.deepEqual(f.closed,['doc-work']);
});

test('omitted document opt-in retains exact legacy policy and text owner identity',async t=>{
 const f=fixture(t,{documents:false});
 assert.deepEqual(f.service.inputFilePolicy(),{enabled:true,format:'utf8-text',...policy,maxBodyBytes:Math.ceil(policy.maxBytes/3)*4+8192});
 const file=await f.upload('doc','legacy',Buffer.from('legacy'),'legacy.md');
 assert.equal(f.providers.get('doc-work').identity,inputFileProfile({directory:f.root,workId:'doc-work',policy}).identity);
 assert.equal(f.providers.get('doc-work').documentIdentity,undefined);assert.equal('kind' in file.blob,false);
 await assert.rejects(f.upload('doc','pdf'),/unsupported-input-file-format/);
});

test('document policies and project scope fail closed before creating Inbox',t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-doc-policy-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const base={inboxFile:join(root,'inbox.sqlite'),openWork:async()=>{throw Error('unreachable');},projects:[{...project,title:'PDF'}]};
 const make=inputFiles=>new MainService({...base,inputFiles:{directory:root,policy,...inputFiles}});
 for(const input of [{documentPolicy},{documentProjects:[project]},{documentPolicy:{maxBytes:Infinity},documentProjects:[project]},
  {documentPolicy:{maxBytes:0},documentProjects:[project]},{documentPolicy:{maxBytes:Number.MAX_SAFE_INTEGER},documentProjects:[project]},
  {documentPolicy:{maxBytes:100,unknown:true},documentProjects:[project]}])assert.throws(()=>make(input),/document-input/);
 for(const targets of [[],Array(65).fill(project),[project,project],[{id:project.id}],[{...project,extra:true}],Array(1),
  [other]])assert.throws(()=>make({documentPolicy,documentProjects:targets}),/document-input/);
 let reads=0;const accessor={get id(){reads++;return project.id;},profileHash:project.profileHash};
 assert.throws(()=>make({documentPolicy,documentProjects:[accessor]}),/document-input/);assert.equal(reads,0);
});

test('document allowance cannot raise individual text or PDF byte bounds',async t=>{
 const f=fixture(t);
 await assert.rejects(f.upload('doc','bigtext',Buffer.alloc(policy.maxBytes+1,65),'big.txt'),/too-large/);
 await assert.rejects(f.upload('doc','bigpdf',Buffer.concat([pdf,Buffer.alloc(documentPolicy.maxBytes)])),/too-large/);
 assert.deepEqual(f.service.inbox.listFileDrafts('doc'),[]);
});
