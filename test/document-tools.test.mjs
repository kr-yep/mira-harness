import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
import {InputFileStore} from '../src/runtime/knowledge/input-file-store.ts';
import {InputFileTools} from '../src/runtime/knowledge/input-file-tools.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {DocumentTools} from '../src/runtime/documents/document-tools.ts';
import {DocumentRunner,defaultDocumentLimits} from '../src/runtime/documents/document-runner.ts';
import {DocumentStore} from '../src/runtime/documents/document-store.ts';
import {createDocumentHostRuntime} from '../src/runtime/documents/document-host-runtime.ts';

const sha=b=>createHash('sha256').update(b).digest('hex');
export const pdf=Buffer.from('%PDF-1.7\nENGINEERING ORIGINAL\n');
// A valid tiny PNG.
export const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=','base64');
export const project={id:'documents',profileHash:'a'.repeat(64)};
const limits={maxPages:16,maxElements:100,maxTextBytes:200000,maxImagePixels:16000000};

/** Writes the folder the real converter leaves behind: request, pipeline result, supervisor result and the bundle. */
export function writeConversion(directory,{pages=[1],sourceSha='1'.repeat(64),sourceName='PRIVATE FILE.pdf',info}={}){
 const bundle=path.join(directory,'bundle');fs.mkdirSync(path.join(bundle,'images'),{recursive:true});
 const doc={schema_name:'DoclingDocument',version:'1.10.0',pages:{'1':{page_no:1,size:{width:100,height:100},
  image:{mimetype:'image/png',uri:pathToFileURL(path.join(directory,'bundle','images','page.png')).href,size:{width:1,height:1}}}},
  texts:Array.from({length:3},(_,i)=>({self_ref:'#/texts/'+i,label:'text',text:'PRIVATE EXTRACTED '+i,orig:'PRIVATE ORIGINAL '+i,
   prov:[{page_no:1,charspan:[0,18],bbox:{l:0,t:0,r:20,b:10,coord_origin:'TOPLEFT'}}]})),pictures:[],tables:[]};
 const files=[{path:'source.md',bytes:Buffer.from('unverified extraction\nsecond line')},{path:'source.json',bytes:Buffer.from(JSON.stringify(doc))},
  {path:'docling.log',bytes:Buffer.from('PRIVATE EXECUTION LOG')},{path:'images/page.png',bytes:png},{path:'conversion.json',bytes:Buffer.from('{}')}];
 for(const file of files)fs.writeFileSync(path.join(bundle,...file.path.split('/')),file.bytes);
 const outputs=files.map(file=>({path:file.path,bytes:file.bytes.length,sha256:sha(file.bytes)}));
 fs.writeFileSync(path.join(directory,'request.json'),JSON.stringify({pages,root:directory,source:{sha256:sourceSha,originalName:sourceName}}));
 fs.writeFileSync(path.join(directory,'pipeline-result.json'),JSON.stringify({outputs,images:[{...outputs.find(x=>x.path==='images/page.png'),width:1,height:1}]}));
 fs.writeFileSync(path.join(directory,'supervisor-result.json'),JSON.stringify({pipelineComplete:true,rootExit:0}));
 if(info)fs.writeFileSync(path.join(directory,'document.json'),JSON.stringify(info));
}

/** Real Inbox, upload store, authority and document store. The converter is replaced by a runner that
 * writes the finished folder at once instead of starting Python. */
export function documentFixture(t,{maxResponseBytes=20000,maxImageBytes=4096}={}){
 const temp=fs.realpathSync(tmpdir()),root=fs.realpathSync(fs.mkdtempSync(path.join(temp,'mira-document-tools-')));
 const inbox=new ServiceInbox(path.join(root,'inbox.sqlite'));inbox.registerConversation('actual-ui','work',project);
 const store=new InputFileStore({directory:root,workId:'work',inbox,policy:{maxBytes:65536,allowedExtensions:['.txt']},documentPolicy:{maxBytes:65536}});
 const documents=path.join(root,'documents'),library=new DocumentStore(path.join(documents,'operations'),limits);
 const processes=new Map(),closeHooks=[],runners=[];let launches=0;const sourceProvider=store.forMain();
 const config={directory:documents,python:'',converter:'',hub:'',limits:{...defaultDocumentLimits,maxSelectedPages:16,maxSourceBytes:8192},
  maxLogBytes:1<<20,stopGraceMs:1000,maxPathChars:259};
 class FixtureRunner extends DocumentRunner{
  start(input){
   const id=this.idFor(input.workId,input.uploadId,input.sourceSha256,input.pages,input.attempt),directory=this.directoryOf(id);
   if(this.info(id))return {id,state:this.state(id)};
   const source=input.read();launches++;fs.mkdirSync(directory,{recursive:true});
   writeConversion(directory,{pages:input.pages,sourceSha:input.sourceSha256,sourceName:source.name,info:{id,workId:input.workId,
    rootRequestId:input.rootRequestId,uploadId:input.uploadId,sourceName:source.name,sourceSha256:input.sourceSha256,pages:input.pages,
    attempt:input.attempt,startedAt:new Date().toISOString()}});
   return {id,state:'done'};
  }
 }
 const factory={maxResponseBytes,maxImageBytes,open:()=>{const runner=new FixtureRunner(config,processes);runners.push(runner);return {runner,store:library};}};
 t.after(async()=>{for(const close of closeHooks)await close();store.close();inbox.close();
  const rel=path.relative(temp,fs.realpathSync(root));assert.ok(rel&&!rel.startsWith('..')&&!path.isAbsolute(rel));fs.rmSync(root,{recursive:true,force:true});});
 return {root,documents,inbox,store,factory,runners,closeHooks,get launches(){return launches;},get provider(){return sourceProvider;},
  upload(id='paper'){return store.upload('actual-ui',id,{name:'PRIVATE FILE.pdf',dataBase64:pdf.toString('base64')});},
  submit(file,binding,client='one'){return inbox.submit({conversationId:'actual-ui',clientRequestId:client,binding,message:'Read original physical page 1 and preserve gaps.',attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});}
 };
}

export async function toolsFixture(t,options={}){
 const f=documentFixture(t,options),authority=new WorkAuthority(path.join(f.root,'authority.sqlite'));authority.create('work');authority.create('other');
 const journal=new MainJournal(path.join(f.root,'main.sqlite'),{id:'document',provider:'faux',model:'faux-1',maxCalls:1,expiresAt:Date.now()+1800000});
 f.closeHooks.push(()=>{journal.close();authority.close();});let active,binding={workId:'work',revision:1};
 const adapter=()=>{const b={...binding};return new InputFileTools({provider:f.provider,directory:f.root,binding:b,project,journal,
  guard:()=>authority.assertCurrent(b),bindingGuard:()=>authority.assertCurrent(b),currentRequest:()=>active});};
 const create=(workId=binding.workId)=>{const inputFiles=adapter(),b={...binding,workId};const documents=new DocumentTools({authority,journal,binding:b,inputFiles,factory:f.factory,
  maxResponseBytes:f.factory.maxResponseBytes,maxImageBytes:f.factory.maxImageBytes,guard:()=>authority.assertCurrent(b),bindingGuard:()=>authority.assertCurrent(b),imageCapable:()=>options.imageCapable!==false});
  const methods=new Map(documents.extension().tools.map(x=>[x.name,x]));let calls=0;return {documents,inputFiles,call:(name,args={},callId=name+'-'+(++calls))=>methods.get(name).execute(args,{callId},{})};};
 const file=f.upload(),files=[file,...Array.from({length:(options.documentCount??1)-1},(_,i)=>f.upload('paper-'+i))];
 const item=files.length===1?f.submit(file,binding):f.inbox.submit({conversationId:'actual-ui',clientRequestId:'one',binding,
  message:'Read original physical page 1 and preserve gaps.',attachments:files.map(file=>({uploadId:file.uploadId,sha256:file.sha256}))});
 let claim=f.inbox.claimNext('fixture');active=item.id;
 let api=create();api.inputFiles.admit(item.id,1,item.message,{requestId:active,revision:1,message:item.message});
 return {...f,file,files,item,authority,journal,get launches(){return f.launches;},get api(){return api;},
  async ready(selected=file){const start=JSON.parse((await api.call('start_document',{rootRequestId:item.id,uploadId:selected.uploadId,pages:[1]})).output[0].text);
   await api.call('collect_document',{documentId:start.documentId});return start.documentId;},
  /** A correction: the conversation moves to the next revision and a new tool set is built for it. */
  rotate(){f.inbox.settle(claim,{state:'answered',message:'fixture done',evidence:[]});authority.amendContext('work',binding.revision,'fixture correction '+binding.revision);
   binding={workId:'work',revision:binding.revision+1};const correction=f.inbox.submit({conversationId:'actual-ui',clientRequestId:'correction-'+binding.revision,binding,message:'Use the earlier PDF.'});
   const nextClaim=f.inbox.claimNext('fixture');assert.equal(nextClaim.request.id,correction.id);active=correction.id;api=create();
   claim=nextClaim;api.inputFiles.admit(correction.id,binding.revision,correction.message,{requestId:correction.id,revision:binding.revision,message:correction.message});return api;},
  forWork:create};
}
const value=result=>JSON.parse(result.output[0].text);

// Imported only for its shared fixture by other tests; avoid registering the tools suite a second time there.
if(path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 test('convert, list, read Markdown and a page, view the page image; no private path or log reaches the model',async t=>{
  const f=await toolsFixture(t),id=await f.ready(),list=value(await f.api.call('list_documents'));
  assert.equal(list.operations.length,1);assert.equal(list.operations[0].state,'done');assert.equal(list.operations[0].markdownPath,'documents/'+id+'.md');
  const markdown=value(await f.api.call('read_document_markdown',{documentId:id,limit:1}));
  assert.equal(markdown.markdown,'unverified extraction');assert.equal(markdown.totalLines,2);assert.equal(markdown.nextOffset,1);
  const page=await f.api.call('read_document_page',{documentId:id,pageNo:1,limit:1});
  assert.equal(value(page).total,3);assert.equal(value(page).items[0].text,'PRIVATE ORIGINAL 0');
  const image=await f.api.call('view_document_page',{documentId:id,pageNo:1});assert.deepEqual(Buffer.from(image.output[1].data,'base64'),png);
  const output=JSON.stringify([list,markdown,page,image.output[0]]);for(const secret of [f.root,'file:','PRIVATE FILE.pdf','PRIVATE EXECUTION LOG'])assert.ok(!output.includes(secret),secret);
  assert.equal(f.launches,1);
 });
 test('the same request returns the same conversion; a retry is a new attempt',async t=>{
  const f=await toolsFixture(t),id=await f.ready(),again=await f.ready();assert.equal(again,id);assert.equal(f.launches,1);
  const retry=value(await f.api.call('start_document',{rootRequestId:f.item.id,uploadId:f.file.uploadId,pages:[1],retryOf:id}));
  assert.notEqual(retry.documentId,id);assert.equal(f.launches,2);
 });
 test('a document stays readable after the conversation moves to a new revision, with no re-adoption',async t=>{
  const f=await toolsFixture(t),id=await f.ready(),next=f.rotate();
  assert.equal(value(await next.call('read_document_page',{documentId:id,pageNo:1})).items[0].text,'PRIVATE ORIGINAL 0');
  assert.equal(value(await next.call('list_documents')).operations[0].documentId,id);
  assert.equal(value(await next.call('read_document_markdown',{documentId:id})).totalLines,2);
 });
 test('another conversation cannot read the document, and an unknown id is refused',async t=>{
  const f=await toolsFixture(t),id=await f.ready(),other=f.forWork('other');
  await assert.rejects(other.call('read_document_page',{documentId:id,pageNo:1}),/document-not-found|outside-work/);
  await assert.rejects(f.api.call('read_document_page',{documentId:'document-'+'0'.repeat(64),pageNo:1}),/document-not-found/);
 });
 test('a conversion made by an earlier version (old table row, no document.json) is listed and readable',async t=>{
  const f=await toolsFixture(t),old='document-'+'ab'.repeat(32);
  const db=new DatabaseSync(path.join(f.root,'authority.sqlite'));
  db.exec(`CREATE TABLE mira_document_effects (id TEXT PRIMARY KEY,specHash TEXT NOT NULL,spec TEXT NOT NULL,workId TEXT NOT NULL,revision INTEGER NOT NULL,
   uploadId TEXT NOT NULL,rawSha256 TEXT NOT NULL,execution TEXT NOT NULL,visibility TEXT NOT NULL,cancelRequested INTEGER NOT NULL DEFAULT 0,nonce TEXT,hostEpoch TEXT,
   events TEXT NOT NULL DEFAULT '[]',stop TEXT,outcome TEXT,bundle TEXT)`);
  db.prepare('INSERT INTO mira_document_effects(id,specHash,spec,workId,revision,uploadId,rawSha256,execution,visibility,bundle) VALUES (?,?,?,?,?,?,?,?,?,?)')
   .run(old,'x',JSON.stringify({originalPages:[1],owner:{rootRequestId:f.item.id}}),'work',1,f.file.uploadId,'r','stopped','stale','{}');
  const revoked='document-'+'cd'.repeat(32);
  db.prepare('INSERT INTO mira_document_effects(id,specHash,spec,workId,revision,uploadId,rawSha256,execution,visibility,bundle) VALUES (?,?,?,?,?,?,?,?,?,?)')
   .run(revoked,'x',JSON.stringify({originalPages:[1],owner:{rootRequestId:f.item.id}}),'work',1,f.file.uploadId,'r','stopped','revoked','{}');db.close();
  writeConversion(path.join(f.documents,'operations',old.slice(9,29)),{});writeConversion(path.join(f.documents,'operations',revoked.slice(9,29)),{});
  const list=value(await f.api.call('list_documents'));assert.deepEqual(list.operations.map(o=>[o.documentId,o.state,o.rootRequestId]).filter(o=>o[0]===old),[[old,'done',f.item.id]]);
  assert.equal(value(await f.api.call('read_document_page',{documentId:old,pageNo:1})).items[0].text,'PRIVATE ORIGINAL 0');
  const other=f.forWork('other');await assert.rejects(other.call('read_document_markdown',{documentId:old}),/outside-work/);
  await assert.rejects(f.api.call('read_document_markdown',{documentId:revoked}),/document-source-withdrawn/,'a conversion an old withdrawal revoked stays unreadable');
 });
 test('withdrawing the uploaded PDF makes its conversion unreadable: Markdown, page data, page image and child-agent copy',async t=>{
  const f=await toolsFixture(t),id=await f.ready();
  assert.equal(value(await f.api.call('read_document_page',{documentId:id,pageNo:1})).items[0].text,'PRIVATE ORIGINAL 0');
  const current=f.inbox.fileDraft('actual-ui',f.file.uploadId);f.inbox.beginFileWithdrawal('actual-ui',f.file.uploadId,current.revision,'withdraw-pdf');
  await assert.rejects(f.api.call('read_document_markdown',{documentId:id}),/unavailable|withdrawn/);
  await assert.rejects(f.api.call('read_document_page',{documentId:id,pageNo:1}),/unavailable|withdrawn/);
  await assert.rejects(f.api.call('view_document_page',{documentId:id,pageNo:1}),/unavailable|withdrawn/);
  assert.throws(()=>f.api.documents.workerSource('documents/'+id+'.md','child'),/unavailable|withdrawn/);
 });
 test('delegation gets the Markdown by path and page images by selection',async t=>{
  const f=await toolsFixture(t),id=await f.ready(),documents=f.api.documents;
  const source=documents.workerSource('documents/'+id+'.md','request');assert.equal(source.content,'unverified extraction\nsecond line');assert.equal(documents.workerSource('notes.md','request'),undefined);
  const pages=documents.workerPages('call',[{documentId:id,pageNo:1}],1<<20);assert.equal(pages.length,1);assert.equal(pages[0].bytes,png.length);
  const images=documents.workerImages(pages,[pages[0].receiptId],1<<20);assert.deepEqual(Buffer.from(images[0].data,'base64'),png);
  assert.throws(()=>documents.workerPages('call',[{documentId:id,pageNo:2}],1<<20),/image-unavailable/);
 });
 test('image capability, host byte caps and the response cap fail closed',async t=>{
  const noImage=await toolsFixture(t,{imageCapable:false}),id=await noImage.ready();
  assert.ok((await noImage.api.call('read_document_page',{documentId:id,pageNo:1})).output.every(x=>x.type==='text'));
  await assert.rejects(noImage.api.call('view_document_page',{documentId:id,pageNo:1}),/image-input-unavailable/);
  const capped=await toolsFixture(t,{maxImageBytes:8}),small=await capped.ready();await assert.rejects(capped.api.call('view_document_page',{documentId:small,pageNo:1}),/byte-cap/);
  const textCap=await toolsFixture(t,{maxResponseBytes:100});await assert.rejects(textCap.api.call('list_documents'),/response-too-large/);
 });
 test('a missing page is refused and an error never exposes a private path',async t=>{
  const f=await toolsFixture(t),id=await f.ready();
  await assert.rejects(f.api.call('read_document_page',{documentId:id,pageNo:2}),/page-unavailable/);
  const g=await toolsFixture(t),broken=await g.ready();
  fs.rmSync(path.join(g.documents,'operations',broken.slice(9,29),'bundle','source.json'));
  await assert.rejects(g.api.call('read_document_page',{documentId:broken,pageNo:1}),error=>!error.message.includes(g.root)&&/^[a-z][a-z0-9-]+$/.test(error.message));
 });
 test('the real runner does not touch the converter until the first conversion, then names what is missing',async t=>{
  const temp=fs.mkdtempSync(path.join(tmpdir(),'mira-runner-')),spawned=[];t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const factory=createDocumentHostRuntime({python:path.join(temp,'missing-python.exe'),converter:path.join(temp,'convert_pdf.py'),cache:{hub:path.join(temp,'hub')},
   toolchain:{files:[{role:'python-launcher',path:'ignored'}]},runtime:{identity:'f'.repeat(64),files:[{path:'x',sha256:'0'.repeat(64)}]}},path.join(temp,'state'),new Map());
  assert.equal(fs.existsSync(path.join(temp,'state')),false);
  const {runner}=factory.open(),read=()=>{spawned.push('read');return {name:'a.pdf',bytes:pdf};};
  const request={workId:'work',rootRequestId:'r',uploadId:'u',sourceSha256:sha(pdf),pages:[1],attempt:1,read};
  assert.throws(()=>runner.start(request),process.platform==='win32'?/document-python-not-found/:/windows-only/);
  fs.writeFileSync(path.join(temp,'missing-python.exe'),'');assert.throws(()=>runner.start(request),process.platform==='win32'?/document-converter-not-found/:/windows-only/);
  assert.deepEqual(spawned,[]);
  assert.throws(()=>runner.start({...request,pages:[1,3]}),/page-selection/);
 });
 test('profiles written by earlier versions still load: hash lists are ignored and paths are read from them',async t=>{
  const temp=fs.mkdtempSync(path.join(tmpdir(),'mira-old-profile-'));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const python=path.join(temp,'python.exe'),converter=path.join(temp,'convert_pdf.py'),hub=path.join(temp,'hub');
  fs.writeFileSync(python,'');fs.writeFileSync(converter,'');fs.mkdirSync(hub);
  const old={directory:temp,profile:{schema:'mira-document-host-profile-v1',pipeline:{...defaultDocumentLimits,maxCacheFiles:64,maxCacheBytes:1},maxPinFiles:10},
   toolchain:{files:[{role:'python-launcher',path:python,sha256:'0'.repeat(64),bytes:1},{role:'converter',path:converter,sha256:'0'.repeat(64),bytes:1}],toolHash:'1'.repeat(64)},
   cache:{schema:'mira-docling-cache-v1',cacheHash:'2'.repeat(64),files:[{role:'layout-ref',root:hub,sha256:'3'.repeat(64)}]},
   runtime:{identity:'4'.repeat(64),root:temp,files:[{path:'a',sha256:'5'.repeat(64)}]},bundle:{limits:{maxPages:8,maxElements:4096,maxTextBytes:1048576,maxImagePixels:16000000}},
   maxResponseBytes:20000,maxImageBytes:8388608,maxObservationBytes:65536,maxLogBytes:1048576,stopGraceMs:3000,maxPathChars:259};
  const factory=createDocumentHostRuntime(old,path.join(temp,'state'),new Map());assert.equal(factory.maxResponseBytes,20000);
  const {runner}=factory.open();if(process.platform==='win32'){
   // With python, converter and cache found, the next step would start the Windows job; stop before that by refusing a bad page range.
   assert.throws(()=>runner.start({workId:'w',rootRequestId:'r',uploadId:'u',sourceSha256:'0'.repeat(64),pages:[0],attempt:1,read:()=>{throw Error('unread');}}),/page-selection/);}
 });
}
