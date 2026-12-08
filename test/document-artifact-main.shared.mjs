import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {documentFixture,png,project} from './document-tools.test.mjs';

// ENGINEERING acceptance only: real SDK, Inbox/source/ledger/bundle/artifact stores
// and real fixed Node check. Producer, stopped-tree proof and model are injected;
// this does not prove PNG decoding, Docling containment or Mira autonomy.
const sha=b=>createHash('sha256').update(b).digest('hex');
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const message=c=>c.messages.findLast(m=>m.role==='toolResult');
const last=c=>{try{return JSON.parse(message(c).content[0].text);}catch(error){console.error(JSON.stringify(message(c)));throw error;}};
const note='# 工程閱讀筆記\n\n![原始第 1 頁](page.png)\n\n擷取未驗證。\n';
async function fixture(t){
 const f=documentFixture(t);f.factory.artifactLimits={maxBytes:4096};
 const root=path.join(f.root,'workspace');fs.mkdirSync(root);fs.writeFileSync(path.join(root,'note.md'),'original');
 const check=`import assert from 'node:assert/strict';import fs from 'node:fs';import {createHash} from 'node:crypto';
 const bytes=fs.readFileSync('page.png');assert.equal(createHash('sha256').update(bytes).digest('hex'),${JSON.stringify(sha(png))});
 assert.equal(fs.readFileSync('note.md','utf8'),${JSON.stringify(note)});assert.match(fs.readFileSync('note.md','utf8'),/!\\[原始第 1 頁\\]\\(page\\.png\\)/);console.log('exact PNG SHA and relative note link accepted');`;
 fs.writeFileSync(path.join(root,'check.mjs'),check);
 const models=createModels(),faux=fauxProvider({api:'main-document-artifact-test',tokensPerSecond:Infinity,models:[{id:'faux-1',input:['text','image']}]});
 models.setProvider(faux.provider);let main,auth=0;const contexts=[];
 const options={directory:f.root,workId:'work',sources:[],models,project,inputFiles:f.provider,documents:f.factory,
  authorize:async()=>{auth++;return {apiKey:'engineering-fixture'};},
  grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:45,expiresAt:Date.now()+600000},
  workspace:{root,files:['note.md','page.png','check.mjs'],writablePaths:['note.md','page.png'],execution:'trusted-local',
   checks:[{id:'exact-png',description:'Check exact PNG bytes and dependent UTF-8 relative link',executable:process.execPath,args:['check.mjs'],sourceFiles:['check.mjs'],timeoutMs:3000}]}};
 main=await openMain(options);f.closeHooks.push(()=>main.close());
 return {...f,root,options,faux,contexts,get main(){return main;},get auth(){return auth;},get launches(){return f.launches;},
  responses(steps){faux.setResponses(steps.map(step=>c=>{contexts.push(structuredClone(c));try{return step(c);}catch(error){console.error(error.stack);throw error;}}));},
  accept(file,client='one'){const item=f.submit(file,main.binding,client),claim=f.inbox.claimNext('fixture');assert.equal(claim.request.id,item.id);
   main.prepareInput(item.id,item.binding.revision,item.message);return {item,claim};},
  async reopen(){await main.close();main=await openMain(options);}};
}
function extraction(f,item,file){
 let id,imageId;return {steps:[()=>tool('list_documents',{}),c=>{
  const source=last(c).sources.find(s=>s.uploadId===file.uploadId);assert.equal(source.rootRequestId,item.id);
  return tool('start_document',{rootRequestId:source.rootRequestId,uploadId:source.uploadId,pages:[1]});},
  c=>{id=last(c).documentId;return tool('collect_document',{documentId:id});},c=>{
   return tool('read_document_page',{documentId:id,pageNo:1,limit:1});},c=>{
   const page=last(c);assert.equal(page.items[0].text,'PRIVATE ORIGINAL 0');
   imageId=page.image.imageId;return tool('view_document_page',{documentId:id,pageNo:1});},c=>{
   assert.deepEqual(Buffer.from(message(c).content[1].data,'base64'),png);assert.equal(message(c).content[1].mimeType,'image/png');
   assert.equal(last(c).image.imageId,imageId);return tool('read_files',{paths:['note.md']});}],
  get id(){return id;},get imageId(){return imageId;},};
}
// One call writes the page image (a new PNG file) and the dependent note; one check, one review (none configured here).
const writeImages=(flow,content=note,extra={})=>tool('write_document_images',{documentId:flow.id,
 images:[{imageId:flow.imageId,path:'page.png',...extra}],files:[{path:'note.md',content}]});
function writeSteps(flow,{content=note,onWrite}={}){
 let result;return {steps:[c=>{assert.equal(last(c).files[0].text,'original');return writeImages(flow,content);},c=>{
  result=last(c);assert.deepEqual(result.written,['note.md','page.png']);assert.equal(result.documentId,flow.id);
  assert.deepEqual(result.images,[{path:'page.png',pageNo:1}]);onWrite?.(result);
  return fauxAssistantMessage('Engineering byte/link check passed; extraction remains unverified.');}],
  };
}
const pngOutput=f=>f.main.outputFiles().items.find(x=>x.name==='page.png');
const writeCount=f=>f.main.journal.entries('workspace-write:work:').length;
const report=(f,caseName)=>console.log(JSON.stringify({caseName,fauxCalls:f.faux.state.callCount,authorizations:f.auth,
 outgoingContexts:f.contexts.length,outgoingImageBlocks:f.contexts.reduce((n,c)=>n+c.messages.flatMap(m=>m.content??[]).filter(x=>x.type==='image').length,0),
 producerLaunches:f.launches,
 writes:writeCount(f)}));


export {sha,tool,message,last,note,fixture,extraction,writeImages,writeSteps,pngOutput,writeCount,report,png};
