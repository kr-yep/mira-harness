// Offline native-process wiring: injected Docling/Main/child, actual candidate files and the agent-file write.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {documentFixture,project} from './document-tools.test.mjs';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>{const message=c.messages.findLast(m=>m.role==='toolResult');assert.equal(message.isError,false,JSON.stringify(message));return JSON.parse(message.content[0].text);};

test('Main delegates Docling Markdown without reading it first; native child reads only the selected text and its sourced file is written',async t=>{
 const f=documentFixture(t),root=path.join(f.root,'workspace'),cand=path.join(f.root,'candidates');fs.mkdirSync(root);
 fs.writeFileSync(path.join(root,'note.md'),'original');
 const models=createModels(),faux=fauxProvider({api:'markdown-worker-offline',tokensPerSecond:Infinity,models:[{id:'faux-1',input:['text']}]});models.setProvider(faux.provider);
 const model='openai-codex/gpt-6.1-sol:medium';let written,ticket,markdownPath,publicationId;
 const main=await openMain({directory:f.root,workId:'work',sources:[],models,project,inputFiles:f.provider,documents:f.factory,
  authorize:async()=>({apiKey:'fixture'}),grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+600000},
  workspace:{root,files:['note.md'],writablePaths:['note.md'],execution:'trusted-local',checks:[{id:'format',description:'fixture format',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:3000}]},
  agentRoutes:[{route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url))],stateDir:path.join(f.root,'native-state'),
   grant:{id:'child',expiresAt:Date.now()+600000,maxCalls:2,timeoutMs:60000,cwd:root,models:{[model]:'openai'},candidateWorkspace:{root:cand}}}],approveAgent:()=>true});
 f.closeHooks.push(()=>main.close());t.after(()=>{delete process.env.FAKE_PI_COPY_MARKDOWN;});
 const file=f.upload(),item=f.submit(file,main.binding);f.inbox.claimNext('fixture');main.prepareInput(item.id,item.binding.revision,item.message);
 faux.setResponses([
  ()=>call('start_document',{rootRequestId:item.id,uploadId:file.uploadId,pages:[1]}),
  c=>call('collect_document',{documentId:last(c).documentId}),
  c=>{const doc=last(c);markdownPath=doc.markdownPath;assert.ok(markdownPath);assert.ok(!JSON.stringify(c.messages).includes('unverified extraction\nsecond line'));
   process.env.FAKE_PI_COPY_MARKDOWN=markdownPath;
   return call('start_agent',{agent:'openai',model,withhold:[],files:[markdownPath,'note.md'],brief:'Read the selected Docling Markdown and copy it to note.md. No images needed.'});},
  c=>{ticket=last(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
  c=>{assert.equal(last(c).state,'completed');return call('read_agent_file',{requestId:ticket.requestId,path:'note.md'});},
  c=>{const result=last(c);assert.equal(result.content,'unverified extraction\nsecond line');
   return call('apply_agent_files',{requestId:ticket.requestId,paths:['note.md']});},
  c=>{written=last(c).written;return fauxAssistantMessage('Offline sourced draft retained');}
 ]);
 const outcome=await main.run(item.id,item.message);assert.equal(outcome.state,'answered',JSON.stringify(outcome));assert.deepEqual(written,['note.md']);
 const candidate=path.join(cand,createHash('sha256').update(ticket.requestId).digest('hex'));
 assert.equal(fs.readFileSync(path.join(candidate,markdownPath),'utf8'),'unverified extraction\nsecond line');
 const names=fs.readdirSync(candidate,{recursive:true}).map(String);assert.ok(!names.some(n=>/\.(png|pdf)$/i.test(n)));
 assert.equal(fs.readFileSync(path.join(root,'note.md'),'utf8'),'unverified extraction\nsecond line','the checked agent file was written');
 assert.equal(f.launches,1,'reuse conversion, no extra Docling or image pass');
});
