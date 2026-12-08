// Offline regression for the observed Main pre-reading failure. No model or converter sends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {documentFixture,project} from './document-tools.test.mjs';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const message=c=>c.messages.findLast(m=>m.role==='toolResult');
const result=c=>{const m=message(c);assert.equal(m.isError,false,JSON.stringify(m));return JSON.parse(m.content[0].text);};

for(const childConfigured of [true,false])test('document body reading: '+(childConfigured?'a configured child route does not close direct reads':'no child configured keeps direct reading'),async t=>{
 const f=documentFixture(t),workspace=path.join(f.root,'workspace');fs.mkdirSync(workspace);
 fs.writeFileSync(path.join(workspace,'note.md'),'original');
 const models=createModels(),faux=fauxProvider({api:'document-read-gate-offline',tokensPerSecond:Infinity,models:[{id:'faux-1',input:['text']}]});models.setProvider(faux.provider);
 const main=await openMain({directory:f.root,workId:'work',sources:[],models,project,inputFiles:f.provider,documents:f.factory,
  authorize:async()=>({apiKey:'fixture'}),grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+600000},
  workspace:{root:workspace,files:['note.md'],writablePaths:['note.md'],execution:'trusted-local',checks:[{id:'format',description:'fixture',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:3000}]},
  ...(childConfigured?{agentRoutes:[{route:'pi-agent',kind:'pi',executable:process.execPath,
   prefixArgs:[fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url))],stateDir:path.join(f.root,'native-state'),
   grant:{id:'child',expiresAt:Date.now()+600000,maxCalls:1,timeoutMs:60000,cwd:workspace,models:{'openai-codex/gpt-6.1-sol:medium':'openai'},candidateWorkspace:{root:path.join(f.root,'candidates')}}}],
   approveAgent:()=>{throw Error('This direct-reading check must not dispatch');}}:{})});
 f.closeHooks.push(()=>main.close());
 const file=f.upload(),item=f.submit(file,main.binding);f.inbox.claimNext('fixture');main.prepareInput(item.id,item.binding.revision,item.message);
 let documentId;
 faux.setResponses([
  ()=>call('start_document',{rootRequestId:item.id,uploadId:file.uploadId,pages:[1]}),
  c=>call('collect_document',{documentId:result(c).documentId}),
  c=>{documentId=result(c).documentId;return call('read_document_markdown',{documentId});},
  c=>{assert.equal(result(c).markdown,'unverified extraction\nsecond line');return fauxAssistantMessage('Offline routing checked');}
 ]);
 const outcome=await main.run(item.id,item.message);
 assert.equal(outcome.state,'answered',JSON.stringify(outcome));assert.equal(f.launches,1);
});
