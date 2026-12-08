// Offline native-process wiring: injected Docling/Main/child, actual candidate files and the agent-file write.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {documentFixture,project,png} from './document-tools.test.mjs';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>{const message=c.messages.findLast(m=>m.role==='toolResult');assert.equal(message.isError,false,JSON.stringify(message));return JSON.parse(message.content[0].text);};

for(const supported of [true,false])test('targeted native page capability='+supported+'; text-only Main and no repeated image send',async t=>{
 const f=documentFixture(t),root=path.join(f.root,'workspace'),cand=path.join(f.root,'candidates');fs.mkdirSync(root);
 fs.writeFileSync(path.join(root,'note.md'),'original');
 const models=createModels(),faux=fauxProvider({api:'markdown-worker-offline',tokensPerSecond:Infinity,models:[{id:'faux-1',input:['text']}]});models.setProvider(faux.provider);
 const model='openai-codex/gpt-6.1-sol:medium';let written,ticket,firstTicket,markdownPath,publicationId;const imageTrace=path.join(f.root,'image-trace.jsonl');process.env.FAKE_PI_IMAGES_OUT=imageTrace;
 const catalog=new Proxy(models,{get(target,key){if(key==='getModel')return (provider,id)=>provider==='openai-codex'&&id==='gpt-6.1-sol'?{input:supported?['text','image']:['text']}:target.getModel(provider,id);
  const value=target[key];return typeof value==='function'?value.bind(target):value;}});
 const main=await openMain({directory:f.root,workId:'work',sources:[],models:catalog,project,inputFiles:f.provider,documents:f.factory,
  authorize:async()=>({apiKey:'fixture'}),grant:{id:'main',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+600000},
  workspace:{root,files:['note.md'],writablePaths:['note.md'],execution:'trusted-local',checks:[{id:'format',description:'fixture format',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:3000}]},
  agentRoutes:[{route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url))],stateDir:path.join(f.root,'native-state'),
   grant:{id:'child',expiresAt:Date.now()+600000,maxCalls:2,timeoutMs:60000,cwd:root,models:{[model]:'openai'},candidateWorkspace:{root:cand}}}],approveAgent:()=>true});
 f.closeHooks.push(()=>main.close());t.after(()=>{delete process.env.FAKE_PI_COPY_MARKDOWN;delete process.env.FAKE_PI_IMAGES_OUT;});
 const file=f.upload(),item=f.submit(file,main.binding);f.inbox.claimNext('fixture');main.prepareInput(item.id,item.binding.revision,item.message);
 faux.setResponses([
  ()=>call('start_document',{rootRequestId:item.id,uploadId:file.uploadId,pages:[1]}),
  c=>call('collect_document',{documentId:last(c).documentId}),
  c=>{const doc=last(c);markdownPath=doc.markdownPath;assert.ok(markdownPath);assert.ok(!JSON.stringify(c.messages).includes('unverified extraction'));
   process.env.FAKE_PI_COPY_MARKDOWN=markdownPath;
   return call('start_agent',{agent:'openai',model,withhold:[],files:[markdownPath,'note.md'],documentPages:[{documentId:doc.documentId,pageNo:1}],brief:'Read the Markdown; inspect only the attached original page for the missing diagram relation. Copy Markdown to note.md.'});},
  ...(supported?[
  c=>{ticket=last(c);firstTicket??=ticket;return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
  c=>{assert.equal(last(c).state,'completed');return call('message_agent',{requestId:ticket.requestId,withhold:[],brief:'Keep the same scoped sources; check the note without requesting or converting another page.'});},
  c=>{ticket=last(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
  c=>{assert.equal(last(c).state,'completed');return call('read_agent_file',{requestId:ticket.requestId,path:'note.md'});},
  c=>{const result=last(c);assert.equal(result.content,'unverified extraction\nsecond line');
   return call('apply_agent_files',{requestId:ticket.requestId,paths:['note.md']});},
  c=>{written=last(c).written;return fauxAssistantMessage('Offline sourced draft retained');}
  ]:[c=>{const error=c.messages.findLast(m=>m.role==='toolResult');assert.equal(error.isError,true);
    assert.match(JSON.stringify(error),/document-worker-image-model-unavailable/);
    return fauxAssistantMessage('Configured model cannot inspect the requested image; no substitute model used.');}])
 ]);
 const outcome=await main.run(item.id,item.message);assert.equal(outcome.state,'answered',JSON.stringify(outcome));
 if(!supported){assert.equal(main.status().workers.length,0);assert.equal(fs.existsSync(imageTrace),false);return;}
 assert.deepEqual(written,['note.md']);
 const candidate=path.join(cand,createHash('sha256').update(firstTicket.requestId).digest('hex'));
 assert.equal(fs.readFileSync(path.join(candidate,markdownPath),'utf8'),'unverified extraction\nsecond line');
 const names=fs.readdirSync(candidate,{recursive:true}).map(String);assert.ok(!names.some(n=>/\.(png|pdf)$/i.test(n)));
 assert.equal(fs.readFileSync(path.join(root,'note.md'),'utf8'),'unverified extraction\nsecond line','the checked agent file was written');
 const sent=fs.readFileSync(imageTrace,'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(sent,[[{mimeType:'image/png',sha256:createHash('sha256').update(png).digest('hex')}],[]]);
 const first=main.journal.get('native-document-pages:'+firstTicket.requestId),followup=main.journal.get('native-document-pages:'+ticket.requestId);
 assert.equal(first.retained.length,1);assert.equal(first.sendIds.length,1);
 assert.deepEqual(followup.retained,first.retained);assert.deepEqual(followup.sendIds,[]);
 assert.ok(!JSON.stringify({first,followup}).includes(png.toString('base64')),'durable manifests contain identity only');
 assert.equal(f.launches,1,'reuse conversion, no extra Docling or image pass');
});
