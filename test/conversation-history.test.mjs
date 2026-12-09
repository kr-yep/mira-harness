import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {conversationHistory} from '../src/runtime/context/conversation-history.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(evidence=[])=>fauxAssistantMessage('verified response');
const result=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const grant=()=>({id:'shared',provider:'faux',model:'faux-1',maxCalls:45,expiresAt:Date.now()+120000});
const cleanup=root=>{assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-history-'));rmSync(root,{recursive:true,force:true});};
function setup(t){
 const root=mkdtempSync(join(tmpdir(),'mira-history-')),faux=fauxProvider({api:'history',tokensPerSecond:0}),models=createModels();models.setProvider(faux.provider);
 const handles=[],catalog=['source','reader'];
 const options={directory:root,grant:grant(),models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,historyCatalog:()=>catalog};
 t.after(async()=>{for(const main of handles)await main.close();cleanup(root);});
 return {root,faux,options,catalog,async open(workId,extra={}){const main=await openMain({...options,workId,...extra});handles.push(main);return main;}};
}

test('Main searches another authorized conversation, reads bounded original words, cites and reopens without another call',async t=>{
 const f=setup(t);f.faux.setResponses([finish(),call('find_conversation_history',{query:'論文'}),c=>{
   const r=result(c);assert.equal(r.total,1);assert.equal(r.items[0].workId,'source');assert.match(r.protocol,/not new/);
   assert.ok(!r.items[0].outcome);return call('read_conversation_turn',{...Object.fromEntries(['workId','revision','requestId'].map(k=>[k,r.items[0][k]])),length:6});
 },c=>{const r=result(c);assert.equal(r.text,'論文需要保留');assert.equal(r.nextStart,6);assert.match(r.source,/input:conversation:source:1:original/);return finish([r.receiptId]);}]);
 let main=await f.open('source');await main.run('original','論文需要保留圖表的來源。請勿上傳全文。');await main.close();
 main=await f.open('reader');assert.equal((await main.run('lookup','找回上次論文的要求')).state,'answered');await main.close();
 const count=f.faux.state.callCount;main=await f.open('reader');assert.equal((await main.run('lookup','找回上次論文的要求')).state,'answered');assert.equal(f.faux.state.callCount,count);
});

test('withdrawn sources and assistant paraphrases stay out of cross-conversation search after restart',async t=>{
 const f=setup(t),memory={file:join(f.root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private']};
 const capture={id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Language',statement:'Use retired-language-marker',conditions:'When writing',topics:['writing'],origin:'user-statement',evidence:'current-request',quote:'retired-language-marker',reason:'User stated'};
 f.faux.setResponses([call('remember',capture),finish(),call('retract_memory',{id:'language',expectedVersion:1,quote:'忘記語言',reason:'Withdrawn'}),finish(),
  call('find_conversation_history',{query:'retired-language-marker'}),c=>{assert.equal(result(c).total,0);return call('find_conversation_history',{query:'鍵盤'});},c=>{
   const r=result(c);assert.equal(r.total,1);assert.match(r.items[0].preview,/保留鍵盤/);assert.ok(!r.items[0].preview.includes('retired-language-marker'));
   assert.equal(r.items[0].redacted,true);return call('read_conversation_turn',{workId:'source',revision:1,requestId:'original'});
  },c=>{const r=result(c);assert.match(r.text,/保留鍵盤/);assert.ok(!r.text.includes('retired-language-marker'));return finish([r.receiptId]);}]);
 let main=await f.open('source',{memory});await main.run('original','retired-language-marker。\n保留鍵盤操作。');
 assert.equal((await main.run('withdraw','忘記語言')).state,'answered');await main.close();
 main=await f.open('reader',{memory});assert.equal((await main.run('lookup','找回保留的原始要求')).state,'answered');
});

test('dependency validation rejects a conversation from a different host profile',t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-history-')),journal=new MainJournal(join(root,'main.sqlite'),grant()),authority=new WorkAuthority(join(root,'work.sqlite'));
 t.after(()=>{journal.close();authority.close();cleanup(root);});
 const catalog=['reader','source','outside'];for(const workId of catalog){authority.create(workId);journal.fixed('host:'+workId,{grantId:'shared',memory:workId==='outside'?'other-scope':'same'});}
 const history=conversationHistory({journal,authority,binding:{workId:'reader',revision:1},directory:root,catalog:()=>catalog,guard:()=>{}});
 // Tools are exercised through Main in the tests above. Check dependency authority directly here.
 journal.fixed('history-dependency:conversation:reader:1:outside',{workId:'outside',stamp:'fake'});
 assert.equal(history.valid(1),false);assert.throws(()=>history.assertFresh(),/conversation-history-changed/);
});

test('ordinary history still finds legacy project-only rows from the same project',async t=>{
 const f=setup(t),project={id:'ordinary',profileHash:digest('ordinary')};
 f.faux.setResponses([finish(),call('find_conversation_history',{query:'legacy marker'}),c=>{
   assert.deepEqual(result(c).items.map(({workId,project})=>[workId,project]),[['source','ordinary']]);
   return finish();
 }]);
 const source=await f.open('source',{project});await source.run('legacy','legacy marker');await source.close();
 const journal=new MainJournal(join(f.root,'main.sqlite'),f.options.grant);
 try{journal.put('host:source',{project:{id:'ordinary'}});}finally{journal.close();}
 const reader=await f.open('reader',{project});
 assert.equal((await reader.run('lookup','Find the earlier legacy marker')).state,'answered');
});
