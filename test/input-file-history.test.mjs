import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {conversationHistory,memoryHistorySource} from '../src/runtime/context/conversation-history.ts';
import {inputFileProfile} from '../src/runtime/knowledge/input-file-store.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {openServiceHost} from '../scripts/service.mjs';
const policy={maxBytes:65536,allowedExtensions:['.md','.txt']};
const grant=()=>({id:'history-files',provider:'faux',model:'faux-1',maxCalls:40,expiresAt:Date.now()+120000});
const tool=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='done',evidence=[])=>fauxAssistantMessage(message);
const result=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const cleanup=root=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-input-history-'));rmSync(root,{recursive:true,force:true});};

test('two missing host profiles do not authorize original words or topic scopes',t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-input-history-')),journal=new MainJournal(join(root,'main.sqlite'),grant()),authority=new WorkAuthority(join(root,'work.sqlite'));
 t.after(()=>{journal.close();authority.close();cleanup(root);});for(const workId of ['reader','source'])authority.create(workId);
 journal.beginInput('conversation:source:1','original','Unregistered scope');
 const options={journal,authority,binding:{workId:'reader',revision:1},directory:root,catalog:()=>['reader','source'],guard:()=>{}};
 assert.deepEqual(conversationHistory(options).topicScopes(),[]);
 assert.equal(memoryHistorySource(options)({kind:'user-message',ref:'main:'+digest(root)+':input:conversation:source:1:original'}),undefined);
});

test('Main rejects a history normalization policy that does not match its installed private provider before authorization',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-input-history-')),models=createModels(),faux=fauxProvider({api:'input-history-invalid',tokensPerSecond:Infinity});models.setProvider(faux.provider);t.after(()=>cleanup(root));
 let auth=0;const profile=inputFileProfile({directory:root,workId:'reader',policy});
 const options={directory:root,workId:'reader',sources:[],models,grant:grant(),authorize:async()=>{auth++;return {apiKey:'synthetic'};},
  historyCatalog:()=>['reader'],historyInputFilePolicy:{...policy,maxBytes:32768},inputFiles:{...profile,request:()=>undefined,available:()=>false,read:()=>{throw Error('must not read');}}};
 await assert.rejects(openMain(options),/input-file-history-profile-conflict/);assert.equal(auth,0);assert.equal(faux.state.callCount,0);
 await assert.rejects(openMain({...options,inputFiles:undefined}),/input-file-history-profile-conflict/);assert.equal(auth,0);
});

test('standard file host imports original user words, never foreign file/reply bytes; replay and withdrawal preserve calls',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-input-history-')),models=createModels(),faux=fauxProvider({api:'input-history-service',tokensPerSecond:Infinity});models.setProvider(faux.provider);
 let auth=0,session;const options={directory:root,workId:'source',sources:[],models,grant:grant(),authorize:async()=>{auth++;return {apiKey:'synthetic'};}};
 const host={options,inputFileIntake:{directory:root,policy},projects:[],resolveProject:()=>({...options})};
 const reopen=async()=>{session=await openServiceHost('unused',undefined,{loader:async()=>host});};await reopen();
 t.after(async()=>{await session.service.close();cleanup(root);});
 const file=await session.service.uploadFile(session.conversationId,'one',{name:'private.md',dataBase64:Buffer.from('FOREIGN_ACCEPTED_BODY').toString('base64')});
 await session.service.uploadFile(session.conversationId,'draft',{name:'draft.md',dataBase64:Buffer.from('FOREIGN_DRAFT_BODY').toString('base64')});
 faux.setResponses([tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'}),finish('FOREIGN_ASSISTANT_PARAPHRASE')]);
 await session.service.submit(session.conversationId,'source-turn','source','保留論文的來源要求。',1,[{uploadId:file.uploadId,sha256:file.sha256}]);await session.service.waitForIdle();
 const reader=session.service.createConversation('reader'),contexts=[];let historyReceipt;
 const checked=c=>{const text=JSON.stringify(c);contexts.push(text);assert.doesNotMatch(text,/FOREIGN_ACCEPTED_BODY|FOREIGN_DRAFT_BODY|FOREIGN_ASSISTANT_PARAPHRASE/);};
 faux.setResponses([c=>{checked(c);return tool('find_conversation_history',{query:'論文'});},c=>{checked(c);const r=result(c);assert.equal(r.total,1);assert.equal(r.items[0].workId,'source');
   return tool('read_conversation_turn',{workId:'source',revision:1,requestId:session.service.inbox.list('source')[0].id});},c=>{checked(c);assert.equal(result(c).text,'保留論文的來源要求。');historyReceipt=result(c).receiptId;
   return tool('input_read',{datasetId:file.blob.datasetId,sourceId:'file'});},c=>{checked(c);assert.equal(c.messages.findLast(m=>m.role==='toolResult').isError,true);return finish('Read original words only.',[historyReceipt]);}]);
 const accepted=await session.service.submit(reader.id,'lookup',reader.workId,'找回先前論文要求。');await session.service.waitForIdle();
 assert.equal(session.service.inbox.get(accepted.id).state,'answered');const count=auth;
 await session.service.close();await reopen();
 const replay=await session.service.submit(reader.id,'lookup',reader.workId,'找回先前論文要求。');await session.service.waitForIdle();assert.equal(replay.id,accepted.id);assert.equal(auth,count);
 const metadata=session.service.files(session.conversationId).items.find(item=>item.uploadId===file.uploadId);
 await session.service.withdrawFile(session.conversationId,file.uploadId,metadata.revision,'withdraw-source');assert.equal(auth,count);
 await session.service.amend(reader.workId,1);const fresh=[];
 faux.setResponses([c=>{checked(c);fresh.push(c);return tool('find_conversation_history',{query:'論文'});},c=>{checked(c);const r=result(c);assert.equal(r.total,1);assert.equal(r.items[0].workId,'source');return finish('Original requirement remains; no foreign source content.');}]);
 const next=await session.service.submit(reader.id,'next',reader.workId,'再次找回要求。');await session.service.waitForIdle();assert.equal(session.service.inbox.get(next.id).state,'answered');
 assert.equal(auth,count+2);assert.ok(fresh.length);assert.equal(session.service.inbox.list('source')[0].outcome.message,'FOREIGN_ASSISTANT_PARAPHRASE');
});
