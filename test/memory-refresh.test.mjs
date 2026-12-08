import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {memoryHistorySource} from '../src/runtime/context/conversation-history.ts';
import {historyRedaction} from '../src/runtime/context/history-redaction.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='Done')=>fauxAssistantMessage(message);
const capture={id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Language',statement:'Use old-language-marker',conditions:'For replies',topics:['writing'],origin:'user-statement',evidence:'current-request',quote:'old-language-marker',reason:'User stated'};

for(const mutation of ['correct','retract'])for(const quoted of [false,true])test('shared memory '+mutation+' refreshes B '+(quoted?'with explicit A quote':'with independent requirements')+' after restart',async t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-memory-refresh-')),handles=[],faux=fauxProvider({api:'memory-refresh-'+mutation,tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);
 const options={directory:root,models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,historyCatalog:()=>['source','reader'],
   memory:{file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private']},
   grant:{id:'shared',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+120000}};
 const open=async workId=>{const main=await openMain({...options,workId});handles.push(main);return main;};
 const serviceOptions={inboxFile:join(root,'inbox.sqlite'),openWork:open};let service;
 t.after(async()=>{await service?.close();for(const main of handles)await main.close();rmSync(root,{recursive:true,force:true});});
 faux.setResponses([call('remember',capture),finish(),finish('DEPENDENT-OLD-REPLY'),
   mutation==='correct'?call('remember',{...capture,expectedVersion:1,statement:'Use new-language-marker',quote:'new-language-marker'}):
     call('retract_memory',{id:'language',expectedVersion:1,quote:'withdraw-language',reason:'User withdrew'}),finish('Memory updated.'),c=>{
       const text=JSON.stringify(c);assert.match(text,/Keep keyboard access/);assert.match(text,/Keep all files local/);
       assert.ok(!text.includes('old-language-marker'));assert.ok(!text.includes('DEPENDENT-OLD-REPLY'));
       assert.match(text,/source-redacted/);if(mutation==='correct')assert.match(text,/Use new-language-marker/);
       return finish('Fresh answer');
     }]);
 let source=await open('source');await source.run('original','old-language-marker.');await source.close();
 const original='Keep keyboard access. '+(quoted?'A said old-language-marker. ':'')+'Keep all files local.';
 let reader=await open('reader');await reader.run('original',original);await reader.close();
 source=await open('source');assert.equal((await source.run('correction',mutation==='correct'?'new-language-marker.':'withdraw-language.')).state,'answered');await source.close();
 reader=await open('reader');reader.journal.db.prepare("INSERT INTO calls VALUES (?,?,?,'unconfirmed',NULL)").run('unknown-effect','shared','hash');
 assert.throws(()=>reader.planInputRefresh(reader.prepareInput('probe',1,'Continue')),/needs-reconciliation/);
 assert.equal(faux.state.callCount,5);assert.equal(reader.binding.revision,1);
 reader.journal.db.prepare("UPDATE calls SET state='completed',response='{}' WHERE id='unknown-effect'").run();await reader.close();
 // No manual amendment in B: the service must refresh before accepting its ordinary next input.
 service=new MainService(serviceOptions);const item=await service.submit('chat-reader','next','reader','Continue with my requirements',1);await service.waitForIdle();
 const delivered=service.inbox.get(item.id).outcome.message;
 assert.equal(delivered,'Fresh answer');
 assert.equal(faux.state.callCount,6);
 const status=await service.status('reader');assert.equal(status.main.binding.revision,2);
 assert.equal(status.main.continuity.includedTurns,1);assert.equal(status.main.continuity.redactedTurns,quoted?1:0);
 assert.equal(status.main.continuity.suppressedReplies,1);assert.deepEqual(status.main.continuity.excludedRevisions,[]);
 await service.close();service=new MainService(serviceOptions);
 assert.equal((await service.submit('chat-reader','next','reader',item.message,1)).state,'answered');await service.waitForIdle();assert.equal(faux.state.callCount,6);
 reader=await open('reader');assert.equal(reader.receipt('original',1).input.message,original);
});

test('foreign deletion provenance needs exact host, scope, catalog, accepted user input and namespace',t=>{
 const root=mkdtempSync(join(tmpdir(),'mira-memory-provenance-')),grant={id:'shared',provider:'faux',model:'faux-1',maxCalls:20,expiresAt:Date.now()+60000};
 const journal=new MainJournal(join(root,'main.sqlite'),grant);t.after(()=>{journal.close();rmSync(root,{recursive:true,force:true});});
 const binding={workId:'reader',revision:1},message='old-language-marker.',key='conversation:source:1';
 const namespace='main:'+digest(root)+':',source={kind:'user-message',ref:namespace+'input:'+key+':original',hash:digest(message),quote:'old-language-marker'};
 const input={revision:1,requestId:'reader-original',message:'Keep files local. old-language-marker.'};
 journal.put('host:reader',{memory:{scopes:['owner']}});journal.put('host:source',{memory:{scopes:['owner']}});
 journal.beginInput(key,'original',message);journal.put('outcome:'+key+':original',{state:'answered'});
 const resolveSource=memoryHistorySource({journal,binding,directory:root,catalog:()=>['source','reader']});
 assert.match(historyRedaction([input],[source],'reader',namespace,resolveSource)(input).message,/Keep files local/);
 for(const bad of [{...source,ref:'main:other:input:'+key+':original'},{...source,hash:digest('wrong')},{...source,ref:namespace+'input:'+key+':missing'}])
   assert.equal(historyRedaction([input],[bad],'reader',namespace,resolveSource),undefined);
 assert.equal(historyRedaction([input],[source],'reader',namespace,memoryHistorySource({journal,binding,directory:root,catalog:()=>['reader']})),undefined);
 journal.put('host:source',{memory:{scopes:['other']}});assert.equal(historyRedaction([input],[source],'reader',namespace,resolveSource),undefined);
 journal.put('host:source',{memory:{scopes:['owner']},project:{id:'other'}});assert.equal(historyRedaction([input],[source],'reader',namespace,resolveSource),undefined);
});
