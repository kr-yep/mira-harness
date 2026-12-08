import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=()=>fauxAssistantMessage('done');
const result=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
function setup(t){
 const root=mkdtempSync(join(tmpdir(),'mira-topics-live-')),faux=fauxProvider({api:'topic-tools',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const handles=[],catalog=['source','reader','third'];
 const options={directory:root,grant:{id:'shared',provider:'faux',model:'faux-1',maxCalls:80,expiresAt:Date.now()+120000},
 models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,historyCatalog:()=>catalog};
 t.after(async()=>{for(const main of handles)await main.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-topics-live-'));rmSync(root,{recursive:true,force:true});});
 return {root,faux,options,catalog,async open(workId,extra={}){const main=await openMain({...options,workId,...extra});handles.push(main);return main;}};
}
const classify=(quote,topics)=>call('set_conversation_topics',{quote,topics,expectedVersion:0,reason:'Current user topic'});

test('Main labels substantive turns independently, corrects membership and replays without new effects',async t=>{
 const f=setup(t);let id;
 f.faux.setResponses([classify('論文分類',['研究','論文']),c=>{id=result(c).receipt.id;return finish();},
  classify('修網頁',['開發']),finish(),
  call('set_conversation_topics',{id:'placeholder',expectedVersion:1,topics:[],reason:'withdraw'})]);
 let main=await f.open('source');assert.equal((await main.run('first','論文分類')).state,'answered');
 assert.equal((await main.run('second','修網頁')).state,'answered');
 let page=main.topicBrowse();assert.equal(page.total,2);assert.equal(page.items.find(i=>i.id===id).requestId,'first');
 const calls=f.faux.state.callCount;await main.close();main=await f.open('source');await main.run('first','論文分類');assert.equal(f.faux.state.callCount,calls);
 f.faux.setResponses([call('set_conversation_topics',{id,expectedVersion:1,topics:['知識整理'],reason:'User correction'}),finish()]);
 await main.run('correct','第一段改成知識整理');assert.equal(main.topicInspect(id).version,2);
 assert.deepEqual(main.topicInspect(id).topics,['知識整理']);assert.equal(main.topicInspect(id).source.quote,'論文分類');
 f.faux.setResponses([call('set_conversation_topics',{id,expectedVersion:2,topics:[],reason:'User removal'}),finish()]);
 await main.run('remove','移除第一段分類');page=main.topicBrowse();assert.equal(page.total,1);assert.deepEqual(page.items[0].topics,['開發']);
});

test('withdrawn source disappears from topic metadata, quotations and search after reopening',async t=>{
 const f=setup(t),memory={file:join(f.root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private']};
 f.faux.setResponses([classify('保留其他要求',['retired-label-derived-from-another-sentence']),call('remember',{id:'p',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Preference',statement:'retired-marker',conditions:'Writing',topics:['writing'],origin:'user-statement',evidence:'current-request',quote:'retired-marker',reason:'User stated'}),finish(),
  call('retract_memory',{id:'p',expectedVersion:1,quote:'忘記',reason:'User withdrawal'})]);
 let main=await f.open('source',{memory});await main.run('first','retired-marker。\n保留其他要求。');const id=main.topicBrowse().items[0].id;
 await main.run('withdraw','忘記');await main.close();main=await f.open('reader',{memory});
 assert.equal(main.topicBrowse().total,0);assert.throws(()=>main.topicInspect(id),/source-unavailable/);
});

test('invented quotes and outdated topic versions cannot create or overwrite links',async t=>{
 const f=setup(t);let id;
 f.faux.setResponses([classify('invented',['wrong']),c=>{assert.match(JSON.stringify(c.messages.at(-1)),/topic-quote-not-in-source/);return classify('real',['right']);},
 c=>{id=result(c).receipt.id;return call('set_conversation_topics',{id,expectedVersion:0,topics:['overwrite'],reason:'stale'});},
 c=>{assert.match(JSON.stringify(c.messages.at(-1)),/Version conflict/);return finish();}]);
 const main=await f.open('source');await main.run('first','real');assert.equal(main.topicBrowse().total,1);assert.deepEqual(main.topicInspect(id).topics,['right']);
});

test('two classifications in one input use distinct durable tool operation identities',async t=>{
 const f=setup(t);f.faux.setResponses([classify('研究',['論文']),classify('開發',['程式']),finish()]);
 let main=await f.open('source');assert.equal((await main.run('mixed','研究；開發')).state,'answered');assert.equal(main.topicBrowse().total,2);
 const count=f.faux.state.callCount;await main.close();main=await f.open('source');await main.run('mixed','研究；開發');
 assert.equal(f.faux.state.callCount,count);assert.equal(main.topicBrowse().total,2);
});
