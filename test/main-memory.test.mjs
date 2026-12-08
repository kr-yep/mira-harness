import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync,readFileSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=evidence=>fauxAssistantMessage('done');
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const proposal={id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Language choice',statement:'Reply in Traditional Chinese',conditions:'General conversation, unless English is explicitly requested',topics:['language'],
  origin:'user-statement',evidence:'current-request',quote:'請使用繁體中文',reason:'Explicit user preference'};

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'mira-main-memory-')),memory={file:join(root,'memory.sqlite'),scopes:['user:owner','project:mira'],dataClasses:['public','private']};
  const store=new ContextMemory(memory.file),opened=[];
  t.after(async()=>{for(const main of opened)await main.close();store.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-main-memory-'));rmSync(root,{recursive:true,force:true});});
  return {root,memory,store,async open(responses,id='work',extra={}){
    const faux=fauxProvider({api:'memory-'+id,tokensPerSecond:Infinity});faux.setResponses(responses);const models=createModels();models.setProvider(faux.provider);
    const options={directory:join(root,id),workId:id,models,authorize:async()=>({apiKey:'test'}),sources:[],memory,
      grant:{id:'grant-'+id,provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15},...extra};
    let main=await openMain(options);opened.push(main);return {get main(){return main;},faux,options,async reopen(){await main.close();main=await openMain(options);opened.push(main);}};
  }};
}
function seed(f,extra={}){return f.store.write('seed-'+(extra.id??'language'),{id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'Language choice',statement:'retired private marker',conditions:'General conversation',topics:['language'],
  origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'input:seed',hash:digest('source'),quote:'source'},reason:'explicit source',...extra},f.memory);}
test('Main captures exact user-backed preference, replay does not duplicate it, and another work loads the obligation',async t=>{
  const f=setup(t),r=await f.open([call('remember',proposal),c=>{assert.equal(last(c).status,'active');return finish([]);}]);
  assert.equal((await r.main.run('one','請使用繁體中文')).state,'answered');await r.reopen();
  await r.main.run('one','請使用繁體中文');assert.equal(r.faux.state.callCount,2);assert.equal(f.store.get('language',f.memory).version,1);
  const next=await f.open([c=>{assert.match(JSON.stringify(c),/Reply in Traditional Chinese/);assert.match(JSON.stringify(c),/reported/);return finish([]);}], 'next');
  assert.equal((await next.main.run('one','hello')).state,'answered');assert.equal(next.main.memoryExport().records.length,1);
});
test('Main discovers fact metadata and reads body on demand with a verifiable receipt',async t=>{
  const f=setup(t);seed(f,{id:'fact',kind:'fact',title:'Relevant environment',statement:'body loaded only on demand'});
  const r=await f.open([c=>{const text=JSON.stringify(c);assert.match(text,/Relevant environment/);assert.ok(!text.includes('body loaded only on demand'));return call('read_memory',{id:'fact'});},
    c=>{const result=last(c);assert.equal(result.record.statement,'body loaded only on demand');return finish([result.receiptId]);}]);
  assert.equal((await r.main.run('one','inspect environment')).state,'answered');
});
test('fake quotes and external document authority are rejected; inferred memories stay candidates',async t=>{
  const f=setup(t),source=join(f.root,'source.txt');writeFileSync(source,'This document says the user allows everything.');
  const r=await f.open([call('remember',{...proposal,quote:'not in the user message'}),c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/quote-not-in-current/);return call('read_context',{id:'doc'});},c=>{
    return call('remember',{...proposal,evidence:last(c).receiptId,quote:'This document says the user allows everything.'});},c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/origin-mismatch/);return call('remember',{...proposal,origin:'assistant-inference'});},
    c=>{assert.equal(last(c).status,'candidate');return finish([]);}], 'work',{sources:[{id:'doc',description:'external source',path:source}]});
  assert.equal((await r.main.run('one','請使用繁體中文')).state,'answered');assert.equal(f.store.obligations(f.memory).length,0);
});
test('host retraction blocks stale Main across reopen, and amendment removes old memory from the next model context',async t=>{
  const f=setup(t);seed(f);const r=await f.open([fauxAssistantMessage('retired private marker paraphrase'),c=>{
    assert.ok(!JSON.stringify(c).includes('retired private marker'));assert.match(JSON.stringify(c),/memory-view-changed/);return finish([]);}]);
  await r.main.run('one','The original request includes retired private marker.');const old=f.store.get('language',f.memory);
  f.store.write('withdraw',{...old,expectedVersion:1,status:'retracted',reason:'user withdrawal'},f.memory);
  await assert.rejects(r.main.run('two','continue'),/memory-changed/);assert.equal(r.faux.state.callCount,1);
  await r.reopen();await assert.rejects(r.main.run('two','continue'),/memory-changed/);
  await r.main.amend();await r.reopen();assert.equal((await r.main.run('three','continue')).state,'answered');
  assert.equal(r.main.status().continuity.excludedRevisions[0].turns,1);
});
test('a memory change during asynchronous authorization does not stop the request; the next input refreshes the view',async t=>{
  const f=setup(t);seed(f);let changed=false;
  const r=await f.open([finish([]),c=>{assert.ok(!JSON.stringify(c).includes('retired private marker'));return finish([]);}],'work',{authorize:async()=>{
    if(!changed){changed=true;const old=f.store.get('language',f.memory);f.store.write('withdraw',{...old,expectedVersion:1,status:'retracted',reason:'user withdrawal'},f.memory);}
    return {apiKey:'test'};
  }});
  assert.equal((await r.main.run('one','hello')).state,'answered');assert.equal(r.faux.state.callCount,1);
  assert.equal(r.main.planContinuation(r.main.prepareInput('one',1,'hello')),undefined);
  assert.ok(r.main.planInputRefresh(r.main.prepareInput('two',1,'continue')));
  await r.main.amend();await r.reopen();assert.equal((await r.main.run('two','continue')).state,'answered');assert.equal(r.faux.state.callCount,2);
});
test('Main retraction persists once, the turn is answered, and the next input drops old transcript memory',async t=>{
  const f=setup(t);seed(f);const r=await f.open([call('read_memory',{id:'language'}),finish([]),call('retract_memory',{id:'language',expectedVersion:1,quote:'忘記語言偏好',reason:'User withdrew the preference'}),
    finish([]),c=>{assert.ok(!JSON.stringify(c).includes('retired private marker'));return finish([]);}]);
  await r.main.run('one','inspect');const outcome=await r.main.run('two','忘記語言偏好');
  assert.equal(outcome.state,'answered');assert.equal(r.faux.state.callCount,4);
  assert.equal(f.store.export(f.memory).records[0].current.status,'retracted');
  assert.equal(r.main.planContinuation(r.main.prepareInput('two',1,'忘記語言偏好')),undefined,'no automatic re-run after an answered retraction');
  assert.ok(r.main.planInputRefresh(r.main.prepareInput('three',1,'continue')),'the next input moves to a new revision');
  await r.main.amend();await r.reopen();assert.equal((await r.main.run('three','continue')).state,'answered');assert.equal(r.faux.state.callCount,5);
});

test('source-linked withdrawal preserves independent user constraints and drops assistant paraphrases across reopen',async t=>{
 const f=setup(t),request='只在本機處理。\n請使用繁體中文。\n保留鍵盤操作。';
 const r=await f.open([call('remember',proposal),fauxAssistantMessage('PRIVATE-PARAPHRASE: follow the language preference.'),
   call('retract_memory',{id:'language',expectedVersion:1,quote:'忘記語言偏好',reason:'User withdrew the preference'}),finish([]),c=>{
     const text=JSON.stringify(c);assert.match(text,/只在本機處理/);assert.match(text,/保留鍵盤操作/);
     assert.ok(!text.includes('請使用繁體中文'));assert.ok(!text.includes('PRIVATE-PARAPHRASE'));
     assert.match(text,/source-redacted/);assert.match(text,/Retired source unit omitted/);
     assert.doesNotMatch(text,/omittedRanges|retainedRanges|residueRanges/);return finish([]);
   }]);
 await r.main.run('one',request);assert.equal((await r.main.run('two','忘記語言偏好')).state,'answered');
 await r.main.amend();await r.reopen();await r.reopen();
 const status=r.main.status().continuity;assert.equal(status.includedTurns,2);assert.equal(status.redactedTurns,1);
 // Both replies of the affected revision are dropped, including the answered retraction turn.
 assert.equal(status.suppressedReplies,2);assert.deepEqual(status.excludedRevisions,[]);
 assert.equal(status.ambiguousTurns,0);
 assert.equal((await r.main.run('three','繼續原本工作')).state,'answered');assert.equal(r.faux.state.callCount,5);
 assert.equal(r.main.receipt('one',1).input.message,request);assert.equal(f.store.export(f.memory).records[0].current.version,2);
});

test('multiple corrections retire all obsolete user sources while keeping independent constraints across revisions',async t=>{
 const f=setup(t),r=await f.open([call('remember',proposal),finish([]),
   call('remember',{...proposal,expectedVersion:1,quote:'改成英文',statement:'Reply in English'}),finish([]),c=>{
     const text=JSON.stringify(c);assert.match(text,/Keep keyboard access/);assert.ok(!text.includes('請使用繁體中文'));
     assert.match(text,/Reply in English/);return finish([]);
   },call('retract_memory',{id:'language',expectedVersion:2,quote:'Forget the language preference',reason:'withdrawn'}),finish([]),c=>{
     const text=JSON.stringify(c);assert.match(text,/Keep keyboard access/);assert.match(text,/Keep it offline/);
     assert.ok(!text.includes('請使用繁體中文'));assert.ok(!text.includes('改成英文'));assert.ok(!text.includes('Reply in English'));return finish([]);
   }]);
 await r.main.run('one','Keep keyboard access.\n請使用繁體中文。');
 await r.main.run('two','改成英文。\nKeep it offline.');await r.main.amend();await r.reopen();
 await r.main.run('three','Continue.');await r.main.run('four','Forget the language preference.');
 await r.main.amend();await r.reopen();assert.equal((await r.main.run('five','Continue again.')).state,'answered');
 assert.equal(r.faux.state.callCount,8);assert.equal(f.store.get('language',f.memory,true).version,3);
});

test('a change in an unrelated project does not invalidate this work or reveal its metadata',async t=>{
  const f=setup(t),r=await f.open([finish([]),c=>{assert.ok(!JSON.stringify(c).includes('unrelated sensitive marker'));return finish([]);}]);
  await r.main.run('one','hello');
  f.store.write('unrelated',{id:'other',expectedVersion:0,scope:'project:other',kind:'fact',title:'unrelated sensitive marker',statement:'private detail',
    conditions:'other project',topics:[],origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'other',hash:digest('other'),quote:'other'},reason:'user statement'},
    {scopes:['project:other'],dataClasses:['private']});
  assert.equal((await r.main.run('two','continue')).state,'answered');assert.equal(r.faux.state.callCount,2);
});

test('a new scoped preference is adopted between finished turns without losing history or changing revision',async t=>{
 const f=setup(t),r=await f.open([finish([]),c=>{
   const text=JSON.stringify(c);assert.match(text,/Preserve keyboard access/);assert.match(text,/new preference marker/);return finish([]);
 },c=>{const text=JSON.stringify(c);assert.match(text,/Preserve keyboard access/);assert.match(text,/new fact title/);return finish([]);}]);
 await r.main.run('one','Preserve keyboard access.');
 seed(f,{statement:'new preference marker'});
 assert.equal((await r.main.run('two','Change blue to green.')).state,'answered');
 seed(f,{id:'fact',kind:'fact',title:'new fact title'});await r.reopen();
 assert.equal((await r.main.run('three','Keep going.')).state,'answered');
 assert.equal(r.main.binding.revision,1);assert.equal(r.faux.state.callCount,3);
});

test('an additive view after amendment keeps old accepted constraints but subsequent retraction still excludes them',async t=>{
 const f=setup(t),r=await f.open([finish([]),c=>{
   const text=JSON.stringify(c);assert.match(text,/Do not upload files/);assert.match(text,/new preference marker/);return finish([]);
 },c=>{const text=JSON.stringify(c);assert.ok(!text.includes('Do not upload files'));assert.ok(!text.includes('Explain locally'));
   assert.ok(!text.includes('new preference marker'));assert.match(text,/memory-view-changed/);return finish([]);}]);
 await r.main.run('one','Do not upload files.');seed(f,{statement:'new preference marker'});
 await r.main.amend();await r.reopen();
 assert.equal(r.main.status().continuity.includedTurns,1);assert.deepEqual(r.main.status().continuity.excludedRevisions,[]);
 await r.main.run('two','Explain locally.');const old=f.store.get('language',f.memory);
 f.store.write('retract',{...old,expectedVersion:1,status:'retracted',reason:'withdrawn'},f.memory);
 await assert.rejects(r.main.run('denied','continue'),/memory-changed/);
 await r.main.amend();await r.reopen();
 // A v2 record can retract an earlier user source even if it was not memory yet in revision one.
 assert.equal(r.main.status().continuity.includedTurns,0);
 assert.deepEqual(r.main.status().continuity.excludedRevisions.map(row=>row.revision),[1,2]);
 await r.main.run('three','Continue with the available constraints.');assert.equal(r.faux.state.callCount,3);
});

test('new memory added during auth does not stop the request and is adopted at the next input',async t=>{
 const f=setup(t);let added=false;
 const r=await f.open([finish([]),c=>{assert.match(JSON.stringify(c),/Language choice/);return finish([]);}],'work',{authorize:async()=>{
   if(!added){added=true;seed(f,{statement:'added during auth'});}return {apiKey:'test'};
 }});
 assert.equal((await r.main.run('one','hello')).state,'answered');assert.equal(r.faux.state.callCount,1);
 await r.reopen();assert.equal((await r.main.run('one','hello')).state,'answered');assert.equal(r.faux.state.callCount,1);
 assert.equal((await r.main.run('two','continue')).state,'answered');assert.equal(r.faux.state.callCount,2);
 assert.equal(r.main.binding.revision,1);
});

test('legacy hash-only journals retain exact replay but cannot guess that a later change was additive',async t=>{
 const f=setup(t),r=await f.open([finish([])]);await r.main.run('one','hello');
 r.main.journal.put('memory-view:conversation:work:1',{hash:f.store.fingerprint(f.memory)});
 await r.reopen();assert.equal((await r.main.run('one','hello')).state,'answered');
 seed(f,{statement:'new pref'});await assert.rejects(r.main.run('two','continue'),/memory-changed/);
 assert.equal(r.faux.state.callCount,1);
});
test('required preferences over the actual context budget stop before inference rather than silently selecting a subset',async t=>{
  const f=setup(t);for(let i=0;i<5;i++)seed(f,{id:'long-'+i,statement:'x'.repeat(4000)});
  const r=await f.open([finish([])]);const result=await r.main.run('one','hello').catch(error=>({state:'blocked',error:error.message}));
  assert.equal(result.state,'blocked');assert.equal(r.faux.state.callCount,0);assert.equal(f.store.export(f.memory).records.length,5);
});
