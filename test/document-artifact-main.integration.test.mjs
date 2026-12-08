import test from 'node:test';
import assert from 'node:assert/strict';
import {fauxAssistantMessage} from '@earendil-works/pi-ai';
import fs from 'node:fs';
import path from 'node:path';
import {sha,tool,message,last,note,fixture,extraction,writeImages,writeSteps,pngOutput,writeCount,report,png} from './document-artifact-main.shared.mjs';

test('SDK writes admitted page PNG plus note in one call, executes exact scratch check, downloads and reopens without replay',async t=>{
 const f=await fixture(t),file=f.upload(),{item,claim}=f.accept(file),flow=extraction(f,item,file),write=writeSteps(flow);
 f.responses([...flow.steps,...write.steps]);const outcome=await f.main.run(item.id,item.message);assert.equal(outcome.state,'answered',JSON.stringify(outcome));
 f.inbox.settle(claim,outcome);assert.equal(f.faux.state.callCount,8);assert.equal(f.launches,1);
 assert.equal(fs.readFileSync(path.join(f.root,'note.md'),'utf8'),note);assert.deepEqual(fs.readFileSync(path.join(f.root,'page.png')),png);
 const output=pngOutput(f);assert.ok(output);assert.match(output.publicationId,/^artifact-[a-f0-9]{64}$/);assert.match(output.fileId,/^[a-f0-9]{64}$/);
 const download=f.main.outputRead(output.publicationId,output.fileId);
 assert.deepEqual(download.bytes,png);assert.equal(download.sha256,sha(png));assert.equal(download.mimeType,'image/png');assert.equal(output.revision,1);
 const record=f.main.journal.entries('workspace-write:work:');assert.equal(record.length,1);assert.deepEqual(record[0].binding,f.main.binding);
 const before={calls:f.main.status().calls,auth:f.auth,launches:f.launches};await f.reopen();
 assert.deepEqual(await f.main.run(item.id,item.message),outcome);assert.deepEqual(f.main.outputRead(output.publicationId,output.fileId).bytes,download.bytes);
 assert.equal(f.auth,before.auth);assert.equal(f.launches,before.launches);assert.equal(f.faux.state.callCount,8);assert.deepEqual(f.main.status().calls,before.calls);
 assert.equal(writeCount(f),1);
 const sent=JSON.stringify(f.contexts);for(const secret of [f.options.directory,'file:','PRIVATE EXECUTION LOG','assets/'])assert.ok(!sent.includes(secret),secret);
 report(f,'write-reopen');
});

test('real fixed check rejects incorrect dependent note and leaves both destination files untouched',async t=>{
 const f=await fixture(t),file=f.upload(),{item}=f.accept(file),flow=extraction(f,item,file);
 f.responses([...flow.steps,c=>writeImages(flow,'![wrong](missing.png)'),c=>{
  assert.deepEqual(last(c).written,[]);assert.deepEqual(last(c).notWritten,['note.md','page.png']);assert.equal(last(c).check.result,'failed');
  assert.match(last(c).check.output,/AssertionError/);return fauxAssistantMessage('Fixed exact byte/link check failed.');}]);
 assert.equal((await f.main.run(item.id,item.message)).state,'answered');assert.equal(fs.readFileSync(path.join(f.root,'note.md'),'utf8'),'original');
 assert.equal(fs.existsSync(path.join(f.root,'page.png')),false);assert.equal(f.main.outputFiles().items.length,0);assert.equal(writeCount(f),0);
 report(f,'fixed-check-rejects-note');
});

test('forged or cross-document imageId and raw image argument cannot write an image',async t=>{
 const f=await fixture(t),file=f.upload(),foreign=f.upload('other-paper');
 const item=f.inbox.submit({conversationId:'actual-ui',clientRequestId:'two-pdfs',binding:f.main.binding,message:'Compare two admitted original PDFs.',
  attachments:[file,foreign].map(x=>({uploadId:x.uploadId,sha256:x.sha256}))});
 assert.equal(f.inbox.claimNext('fixture').request.id,item.id);f.main.prepareInput(item.id,item.binding.revision,item.message);
 const flow=extraction(f,item,file);let other,otherImage;
 f.responses([...flow.steps,()=>tool('start_document',{rootRequestId:item.id,uploadId:foreign.uploadId,pages:[1]}),c=>{
  other=last(c).documentId;assert.notEqual(other,flow.id);return tool('collect_document',{documentId:other});},()=>tool('read_document_page',{documentId:other,pageNo:1}),c=>{
  otherImage=last(c).image.imageId;assert.notEqual(otherImage,flow.imageId);return tool('write_document_images',{documentId:flow.id,images:[{imageId:otherImage,path:'page.png'}]});},c=>{
  assert.equal(message(c).isError,true);assert.match(JSON.stringify(message(c).content),/image-not-in-document/);
  return tool('write_document_images',{documentId:flow.id,images:[{imageId:'page-image-'+'f'.repeat(64),path:'page.png'}]});},c=>{
  assert.equal(message(c).isError,true);return tool('write_document_images',{documentId:flow.id,images:[{imageId:flow.imageId,path:'page.png',dataBase64:png.toString('base64')}]});},c=>{
  assert.equal(message(c).isError,true);return fauxAssistantMessage('Rejected foreign, forged and raw image arguments.');}]);
 const result=await f.main.run(item.id,item.message);assert.equal(result.state,'answered',JSON.stringify(result));
 assert.equal(writeCount(f),0);assert.equal(fs.existsSync(path.join(f.root,'page.png')),false);
 report(f,'foreign-forged-raw-image');
});
