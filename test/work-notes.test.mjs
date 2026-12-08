import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {workContinuity} from '../src/runtime/main/work-continuity.ts';
import {workingNotes} from '../src/runtime/context/work-notes.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=(message='Done',evidence=[])=>fauxAssistantMessage(message);
const result=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content[0].text);
async function fixture(t,withWorkspace=false){
 const directory=mkdtempSync(join(tmpdir(),'mira-work-notes-')),faux=fauxProvider({api:'work-notes',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const path=join(directory,'source.txt');writeFileSync(path,'Current file content.');
 const options={directory,workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[{id:'source',description:'Current source',path}],
  grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+120000,maxCalls:60}};
 if(withWorkspace){const root=join(directory,'project');mkdirSync(root);writeFileSync(join(root,'code.txt'),'original');
  options.workspace={root,files:['code.txt'],writablePaths:['code.txt'],execution:'trusted-local',
   checks:[{id:'check',description:'Existing host check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:5000}]};}
 let main=await openMain(options);t.after(async()=>{await main.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-work-notes-'));rmSync(directory,{recursive:true,force:true});});
 return {options,faux,get main(){return main;},async reopen(){await main.close();main=await openMain(options);}};
}
test('source-bound note crosses the history limit, keeps proposal and later correction, and retrieves uncited original text after restart',async t=>{
 const f=await fixture(t),proposal='Use two columns and amber labels.';
 f.faux.setResponses([()=>finish(proposal)]);await f.main.run('proposal','Suggest a layout.');
 const original='Yes, use that arrangement. Preserve keyboard access.\r\n'+'Reference material. '.repeat(2700)+'\nFINAL_CONDITION: no network calls.';
 f.faux.setResponses([()=>call('checkpoint_work',{note:'The user accepted the two-column arrangement. Preserve keyboard access. Labels are amber unless later corrected. Recheck the full original final condition before acting.',quotes:[
  {source:'current-request',quote:'Preserve keyboard access.'},
  {source:'input:conversation:work:1:proposal',kind:'assistant',quote:proposal}
 ]}),()=>finish('Requirements recorded.'),()=>finish('Green replaces amber.')]);
 await f.main.run('requirements',original);await f.main.run('correction','Use green instead of amber; keep the other constraints.');
 await f.main.amend();await f.reopen();const state=f.main.status();
 assert.ok(state.continuity.rawBytes>49152);assert.ok(state.continuity.bytes<49152);assert.equal(state.continuity.projectedTurns,1);
 assert.equal(state.continuity.evictedUserTurns,1);
 f.faux.setResponses([c=>{
  const text=JSON.stringify(c);assert.match(text,/Use two columns and amber labels/);assert.match(text,/Use green instead of amber/);assert.match(text,/Preserve keyboard access/);
  assert.doesNotMatch(text,/semanticCompletenessProven/);assert.doesNotMatch(text,/Reference material\. Reference material/);
  assert.match(text,/archivedInput/);assert.match(text,/Suggest a layout/,'short original instructions stay visible');
  assert.doesNotMatch(text,/Requirements recorded\.|Green replaces amber\./,'projected suffix must not reinsert old result bodies');
  return call('find_work_history',{query:'FINAL_CONDITION'});
 },c=>{const r=result(c);assert.equal(r.total,1);assert.equal(r.items[0].requestId,'requirements');
  return call('read_work_turn',{source:r.items[0].source,offset:[...original].length-40,length:4000});
 },c=>{const r=result(c);assert.equal(r.text,[...original].slice(-40).join(''));assert.match(r.text,/no network calls/);return finish('Use green, two columns, keyboard access, no network.',[r.receiptId]);}]);
 assert.equal((await f.main.run('continue','Confirm the original final condition before proceeding.')).state,'answered');
 const calls=f.faux.state.callCount;await f.reopen();assert.equal((await f.main.run('continue','Confirm the original final condition before proceeding.')).state,'answered');
 assert.equal(f.faux.state.callCount,calls);assert.equal(f.main.receipt('requirements',1).input.message,original);
});
test('invalid or overlapping quotes fail, notes cannot be cited as proof, and original user input remains intact',async t=>{
 const f=await fixture(t);let noteId;
 f.faux.setResponses([()=>call('checkpoint_work',{note:'candidate',quotes:[{source:'current-request',quote:'invented permission'}]}),c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/not-exact/);return call('checkpoint_work',{note:'candidate',quotes:[{source:'current-request',quote:'Keep keyboard'},{source:'current-request',quote:'keyboard access'}]});
 },c=>{assert.match(JSON.stringify(c.messages.at(-1)),/overlapping/);return call('checkpoint_work',{note:'Keep keyboard access; no delivery yet.',quotes:[{source:'current-request',quote:'Keep keyboard access.'}]});
 },c=>{noteId=result(c).id;return finish('Claimed done',[noteId]);},c=>{
  assert.match(JSON.stringify(c.messages.at(-1)),/unknown-evidence/);return finish('Only recorded the condition.');
 }]);
 assert.equal((await f.main.run('one','Keep keyboard access.')).state,'answered');assert.equal(f.main.journal.entries('work-note:work:').length,1);
 assert.equal(f.main.receipt('one').input.message,'Keep keyboard access.');assert.ok(noteId);
});

test('a changed or missing prefix invalidates a note, with no fallback to an older interpretation',async t=>{
 const f=await fixture(t);const raw='Keep local. '+'context '.repeat(6500);
 f.faux.setResponses([()=>call('checkpoint_work',{note:'Earlier interpretation',quotes:[{source:'current-request',quote:'Keep local.'}]}),
  ()=>call('checkpoint_work',{note:'Latest interpretation',quotes:[{source:'current-request',quote:'Keep local.'}]}),()=>finish()]);
 await f.main.run('one',raw);await f.main.amend();await f.reopen();
 const journal=f.main.journal,authority=f.main.authority,binding=f.main.binding;
 const original=workContinuity(journal,authority,binding,{});
 const notes=workingNotes({journal,binding,view:()=>original,currentSource:()=>original.turns[0].source,guard:()=>{}});
 assert.match(notes.project(original).text,/Latest interpretation/);
 const newest=journal.latestEntry('work-note:work:');journal.put('work-note:work:'+newest.id,{...newest,basis:'changed'});
 assert.equal(notes.project(original),original,'an invalidated note falls back to the plain view, not to an older note');
 journal.put('work-note:work:'+newest.id,newest);
 const changed={...original,turns:original.turns.map(t=>({...t,message:t.message.replace('Keep local.','[withdrawn]'),omittedRanges:[{start:0,end:11}]}))};
 assert.equal(notes.project(changed),changed);
 assert.equal(notes.project({...original,turns:[]}).status.bytes,original.status.bytes);
});

test('service applies a useful note before the next input exactly once and preserves correction and restart receipts',async t=>{
 const f=await fixture(t),raw='Keep keyboard access. '+'reference '.repeat(5400);
 f.faux.setResponses([()=>call('checkpoint_work',{note:'Keep keyboard access.',quotes:[{source:'current-request',quote:'Keep keyboard access.'}]}),()=>finish()]);
 await f.main.run('initial',raw);await f.main.close();
 const options={inboxFile:join(f.options.directory,'inbox.sqlite'),openWork:()=>openMain(f.options)};
 let service=new MainService(options);t.after(async()=>service.close());
 f.faux.setResponses([c=>{
  const text=JSON.stringify(c);assert.match(text,/Keep keyboard access/);assert.match(text,/Use green labels/);
  assert.doesNotMatch(text,/reference reference reference/);return finish('Green labels with keyboard access.');
 },()=>call('checkpoint_work',{note:'Keep keyboard access and green labels.',quotes:[{source:'current-request',quote:'Confirm.'}]}),()=>finish('Confirmed.')]);
 const item=await service.submit('chat','correction','work','Use green labels.',1);await service.waitForIdle();
 assert.equal(service.inbox.get(item.id).outcome.message,'Green labels with keyboard access.');
 assert.equal(service.inbox.get(item.id).binding.revision,1);assert.equal((await service.status('work')).main.binding.revision,2);
 const next=await service.submit('chat','next','work','Confirm.',2);await service.waitForIdle();
 assert.equal(service.inbox.get(next.id).state,'answered');assert.equal((await service.status('work')).main.binding.revision,2);
 const count=f.faux.state.callCount;await service.close();service=new MainService(options);
 assert.equal((await service.submit('chat','correction','work',item.message,1)).state,'answered');await service.waitForIdle();
 assert.equal(f.faux.state.callCount,count);
 // The newer note covers revision 2. Reopening revision 2 must still use its pinned revision-1 note.
 const reopened=(await service.status('work')).main;assert.equal(reopened.binding.revision,2);
 assert.ok(reopened.continuity.bytes<49152);assert.equal(reopened.continuity.projectedTurns,1);
 f.faux.setResponses([c=>{assert.match(JSON.stringify(c),/Keep keyboard access and green labels/);return finish('Next revision.');}]);
 const later=await service.submit('chat','later','work','Continue.',2);await service.waitForIdle();
 assert.equal(service.inbox.get(later.id).state,'answered');assert.equal((await service.status('work')).main.binding.revision,3);
 await service.close();
 await f.reopen();assert.equal(f.main.receipt('initial',1).input.message,raw);
});

for(const reason of ['missing','invalid','oversized-suffix'])test('history recovery reads originals and resumes normal work after '+reason+' note',async t=>{
 const f=await fixture(t,reason==='missing'),raw='Keep keyboard access. '+'reference '.repeat(5500)+'\nNO_NETWORK: keep all processing local.';
 if(reason!=='missing'){
  f.faux.setResponses([()=>call('checkpoint_work',{note:'Previous note.',quotes:[{source:'current-request',quote:'Original request.'}]}),()=>finish('Previous proposal.')]);
  await f.main.run('earlier','Original request.');
  if(reason==='invalid'){
   const note=f.main.journal.latestEntry('work-note:work:');f.main.journal.put('work-note:work:'+note.id,{...note,basis:'invalid'});
  }
 }
 f.faux.setResponses([()=>finish('Use two columns and amber labels.')]);await f.main.run('large',raw);
 const before=f.main.status().calls.length;
 const views=workContinuity(f.main.journal,f.main.authority,{...f.main.binding,revision:2},{}).turns;
 await f.main.close();
 const service=new MainService({inboxFile:join(f.options.directory,'inbox.sqlite'),openWork:async()=>{await f.reopen();return f.main;}});
 t.after(async()=>service.close());
 const reads=[];
 for(const turn of views)for(const kind of ['user','assistant']){
  const text=kind==='user'?turn.message:turn.outcome?.message;if(!text)continue;
  const points=[...text];for(let offset=0;offset<points.length;offset+=4000){
   reads.push({source:turn.source,kind,offset,length:4000});
  }
 }
 const checkpoint=()=>call('checkpoint_work',{note:'Keep keyboard access; all processing local; accepted two columns, green now replaces amber.',quotes:[
  {source:'input:conversation:work:1:large',quote:'NO_NETWORK: keep all processing local.'},
  {source:'current-request',quote:'Use green instead of amber.'}
 ]});
 let readIndex=0;
 const nextRead=c=>{const r=result(c);assert.equal(r.source,reads[readIndex-1].source);
  return readIndex<reads.length?call('read_work_turn',reads[readIndex++]):checkpoint();};
 f.faux.setResponses([
  c=>{assert.equal(f.main.status().historyRecovery.ready,false);assert.match(JSON.stringify(c),/history-recovery/);assert.doesNotMatch(JSON.stringify(c),/reference reference reference/);
   return reason==='missing'?call('edit_files',{edits:[{path:'code.txt',find:'original',replace:'wrong premature effect'}]}):call('read_context',{id:'source'});},
  c=>{assert.match(JSON.stringify(c.messages.at(-1)),/history-recovery-required/);return checkpoint();},
  c=>{const r=result(c);assert.equal(r.recovery.ready,false);assert.ok(r.recovery.unreadSources>0);
   assert.ok(f.main.journal.latestEntry('work-note:work:').recoveryPending);return call('read_work_turn',reads[readIndex++]);},
  ...reads.map(()=>nextRead),
  c=>{assert.equal(result(c).recovery.ready,true);return call('read_context',{id:'source'});},
  c=>{assert.equal(result(c).text,'Current file content.');return finish('Recovered: local, keyboard, two columns, green.',[result(c).receiptId]);}
 ]);
 const message='Use green instead of amber.';
 const item=await service.submit('chat','recover','work',message,1);await service.waitForIdle();
 const outcome=service.inbox.get(item.id).outcome;assert.equal(outcome.state,'answered');assert.equal(f.main.status().historyRecovery.ready,true);
 assert.equal(item.binding.revision,1);assert.equal(f.main.binding.revision,2);
 if(reason==='missing'){assert.equal(f.main.journal.entries('workspace-write:work:').length,0);assert.equal(readFileSync(join(f.options.workspace.root,'code.txt'),'utf8'),'original');}
 assert.ok(f.main.status().calls.length>before);const count=f.faux.state.callCount;
 await service.close();await f.reopen();assert.equal(f.main.status().historyRecovery.ready,true);
 assert.deepEqual(await f.main.run(item.id,message),outcome);assert.equal(f.faux.state.callCount,count);
 assert.equal(f.main.receipt('large',1).input.message,raw);
 await f.main.amend();await f.reopen();assert.equal(f.main.status().historyRecovery,null);assert.ok(f.main.status().continuity.bytes<49152);
});

test('Unicode read gaps and incomplete recovery notes cannot authorize restart or later revision',async t=>{
 const f=await fixture(t);f.faux.setResponses([()=>finish()]);await f.main.run('large','Keep local. '+'🟢約束'.repeat(5500));
 await f.main.amend();await f.reopen();
 f.faux.setResponses([()=>call('read_work_turn',{source:'input:conversation:work:1:large',offset:8000,length:4000}),
  c=>{assert.equal([...result(c).text].length,4000);return call('read_work_turn',{source:'input:conversation:work:1:large',offset:0,length:4000});},
  ()=>call('checkpoint_work',{note:'Unreviewed guess.',quotes:[{source:'current-request',quote:'Continue.'}]}),
  c=>{assert.equal(result(c).recovery.ready,false);assert.equal(result(c).recovery.next[0].offset,4000);
   return fauxAssistantMessage('Recovery not complete.');}]);
 await f.main.run('partial','Continue.');await f.reopen();assert.equal(f.main.status().historyRecovery.ready,false);
 await f.main.amend();await f.reopen();assert.equal(f.main.status().historyRecovery.ready,false);
 assert.doesNotMatch(f.main.status().continuity.noteId??'',/note-/);
});

test('each recovery inference receives current coverage, archived reads remain read-only retrievable, and edits require checkpoint',async t=>{
 const f=await fixture(t,true),raw='Keep keyboard access. '+'reference '.repeat(5500)+'\nFINAL_CONDITION: keep all processing local.';
 f.faux.setResponses([()=>finish('Prior formal reply.')]);await f.main.run('large',raw);
 await f.main.amend();await f.reopen();
 const source='input:conversation:work:1:large',pages=[...raw].length;let archivedRef,requests=0;
 const progress=c=>{
  requests++;
  const message=c.messages.find(m=>m.role==='user'&&m.content.some?.(b=>b.type==='text'&&b.text.includes('history-recovery-progress')));
  assert.ok(message,'every inference needs authoritative host progress');
  const value=JSON.parse(message.content[0].text);
  assert.deepEqual(value.recovery,f.main.status().historyRecovery);
  return value.recovery;
 };
 const responses=[];
 const step=fn=>responses.push(c=>fn(c,progress(c)));
 step((_c,p)=>{assert.equal(p.next[0].offset,0);return call('read_work_turn',{source,offset:0,length:4000});});
 step((c,p)=>{assert.equal(result(c).recovery.next[0].offset,4000);assert.equal(p.nextAction,'read_work_turn');
  return call('read_work_turn',{source,offset:0,length:4000});});
 step((c,p)=>{assert.equal(result(c).recovery.next[0].offset,4000);assert.equal(p.next[0].offset,4000);
  return call('read_work_turn',{source,offset:4000,length:4000});});
 for(const offset of [8000,12000,16000])step((_c,p)=>{
  assert.equal(p.next[0].offset,offset);return call('read_work_turn',{source,offset,length:4000});
 });
 step((c,p)=>{
  const marker=c.messages.filter(m=>m.role==='toolResult'&&m.toolName==='read_work_turn')
   .map(m=>JSON.parse(m.content[0].text)).find(v=>v.kind==='earlier-tool-output');
  assert.ok(marker,'pages must actually be compacted, not permanently exempted');archivedRef=marker.ref;
  assert.equal(p.ready,false);return call('mira_memory',{action:'read',ref:archivedRef,limit:1000});
 });
 step((c,p)=>{assert.ok(result(c).text.includes('Keep keyboard access.'));assert.equal(p.ready,false);
  return call('mira_memory',{action:'write',ref:archivedRef});});
 step((c,p)=>{assert.equal(c.messages.findLast(m=>m.role==='toolResult').isError,true);assert.equal(p.ready,false);
  return call('mira_memory',{action:'read',ref:archivedRef,note:'unknown properties must never be accepted'});});
 step((c,p)=>{assert.equal(c.messages.findLast(m=>m.role==='toolResult').isError,true);assert.equal(p.ready,false);
  assert.equal(f.main.journal.entries('work-note:work:').length,0);
  return call('read_work_turn',{source,offset:20000,length:4000});});
 for(let offset=24000;offset<pages;offset+=4000)step((_c,p)=>{
  assert.equal(p.next[0].offset,offset);return call('read_work_turn',{source,offset,length:4000});
 });
 step((c,p)=>{assert.equal(result(c).recovery.unreadSources,0);assert.equal(p.nextAction,'checkpoint_work');
  // Optional relevant proposal retrieval remains available, but is not required for coverage.
  return call('read_work_turn',{source,kind:'assistant',length:4000});});
 step((c,p)=>{assert.equal(result(c).recovery.unreadSources,0);assert.equal(p.nextAction,'checkpoint_work');assert.equal(p.ready,false);
  return call('read_work_turn',{source,offset:0,length:4000});});
 step((c,p)=>{assert.equal(result(c).recovery.nextAction,'checkpoint_work');assert.equal(p.unreadSources,0);assert.equal(p.ready,false);
  return call('edit_files',{edits:[{path:'code.txt',find:'original',replace:'premature'}]});});
 step((c,p)=>{assert.match(JSON.stringify(c.messages.at(-1)),/history-recovery-required/);assert.equal(p.ready,false);
  return call('checkpoint_work',{note:'Keyboard access; local processing; green replaces amber. Publication still unresolved.',quotes:[
   {source,quote:'FINAL_CONDITION: keep all processing local.'},{source:'current-request',quote:'Use green instead of amber.'}]});});
 step((c,p)=>{assert.equal(result(c).recovery.ready,true);assert.equal(p.nextAction,'continue-current-request');
  return finish('Reviewed originals and corrections.');});
 f.faux.setResponses(responses);
 const outcome=await f.main.run('recover','Use green instead of amber.');assert.equal(outcome.state,'answered');
 assert.equal(requests,responses.length);assert.equal(readFileSync(join(f.options.workspace.root,'code.txt'),'utf8'),'original');
 const count=f.faux.state.callCount;await f.reopen();assert.equal(f.main.status().historyRecovery.ready,true);
 assert.deepEqual(await f.main.run('recover','Use green instead of amber.'),outcome);assert.equal(f.faux.state.callCount,count);
});

test('incremental recovery draft survives Unicode batches and restart, invalidates on changed sources, and needs a new final checkpoint',async t=>{
 const f=await fixture(t),raw='Preserve keyboard access.\n'+'🟢歷史'.repeat(5500)+'\nFINAL_CONDITION: local only.';
 f.faux.setResponses([()=>finish('Prior amber proposal.')]);await f.main.run('unicode',raw);
 await f.main.amend();await f.reopen();
 const source='input:conversation:work:1:unicode';
 const feedback=c=>JSON.parse(c.messages.find(m=>m.role==='user'&&m.content.some?.(b=>b.text?.includes('history-recovery-progress'))).content[0].text);
 f.faux.setResponses([
  c=>{assert.equal(feedback(c).recovery.next[0].offset,0);return call('read_work_turn',{source,offset:0,length:4000});},
  c=>{assert.equal([...result(c).text].length,4000);return call('read_work_turn',{source,offset:0,length:4000});},
  c=>{assert.equal(result(c).recovery.coveredCharacters,4000);return call('read_work_turn',{source,offset:4000,length:4000});},
  c=>{assert.equal(feedback(c).recovery.nextAction,'checkpoint_work');assert.equal(feedback(c).recovery.coveredCharacters,8000);
   return call('checkpoint_work',{note:'Incomplete: preserve keyboard access; prior proposal amber. Final source constraints and later corrections still unread.',quotes:[
    {source,quote:'Preserve keyboard access.'},{source,kind:'assistant',quote:'Prior amber proposal.'},{source:'current-request',quote:'Continue.'}]});},
  c=>{const p=feedback(c);assert.equal(p.draft.recoveryPending,true);assert.match(p.draft.note,/Incomplete/);
   assert.equal(p.recovery.nextAction,'read_work_turn');assert.equal(p.recovery.uncheckpointedCharacters,0);assert.equal(p.recovery.ready,false);
   return call('read_work_turn',{source,offset:8000,length:4000});},
  c=>{assert.equal(feedback(c).recovery.coveredCharacters,12000);
   return fauxAssistantMessage('Paused with incomplete draft.');}
 ]);
 await f.main.run('partial','Continue.');
 const candidate=f.main.journal.latestEntry('work-note:work:');assert.equal(candidate.recoveryPending,true);assert.equal(candidate.recoveryCoveredCharacters,8000);
 let current=workContinuity(f.main.journal,f.main.authority,{...f.main.binding,revision:f.main.binding.revision+1},{});
 const stable=current,notes=workingNotes({journal:f.main.journal,binding:f.main.binding,view:()=>current,currentSource:()=>source,guard:()=>{}});
 const status=notes.recovery(stable).status;
 assert.equal(status().draftId,candidate.id);assert.equal(notes.project(stable),stable,'pending draft must not project ordinary continuity');
 current={...stable,turns:stable.turns.map(turn=>turn.source===source?{...turn,outcome:{...turn.outcome,message:'Changed assistant proposal.'}}:turn)};
 assert.equal(status().draftId,null,'assistant quote hash change invalidates draft even when user basis stays identical');
 current={...stable,turns:stable.turns.map(turn=>turn.source===source?{...turn,message:turn.message+'changed source'}:turn)};
 assert.equal(status().draftId,null,'user source/basis change invalidates draft');
 assert.equal(status().next[0].offset,0,'changed source cannot reuse old-hash read coverage');
 current={...stable,turns:stable.turns.map(turn=>turn.source===source?{...turn,omittedRanges:[{start:0,end:5}]}:turn)};
 assert.equal(status().draftId,null,'redacted source invalidates draft');
 current=stable;f.main.journal.put('work-note:work:'+candidate.id,{...candidate,basis:'invalid'});
 assert.equal(status().draftId,null);f.main.journal.put('work-note:work:'+candidate.id,candidate);
 await f.reopen();assert.equal(f.main.status().historyRecovery.draftId,candidate.id);assert.equal(f.main.status().historyRecovery.ready,false);
 f.main.journal.put('work-note:work:'+candidate.id,{...candidate,basis:'invalid-after-restart'});
 await f.reopen();assert.equal(f.main.status().historyRecovery.draftId,null);assert.equal(f.main.status().historyRecovery.ready,false);
 f.main.journal.put('work-note:work:'+candidate.id,candidate);await f.reopen();
 assert.equal(f.main.status().historyRecovery.draftId,candidate.id);
 const correction='Correction: green replaces amber; contact permission withdrawn.';
 f.faux.setResponses([
  c=>{const p=feedback(c);assert.equal(p.draft.id,candidate.id);assert.equal(p.draft.recoveryPending,true);
   assert.equal(p.recovery.next[0].offset,8000);return call('read_work_turn',{source,offset:8000,length:4000});},
  ()=>call('checkpoint_work',{note:'Incomplete: preserve keyboard access. Green now replaces amber; contact permission withdrawn. Need unread tail and formal reply before final checkpoint.',quotes:[
   {source,quote:'Preserve keyboard access.'},{source:'current-request',quote:correction}]}),
  c=>{const p=feedback(c);assert.match(p.draft.note,/Green now replaces amber/);assert.equal(p.recovery.ready,false);
   assert.ok(p.draft.quotes.some(q=>q.quote===correction&&q.source.endsWith(':corrected')));
   return call('read_work_turn',{source,offset:12000,length:4000});},
  ()=>call('read_work_turn',{source,offset:16000,length:4000}),
  ()=>call('read_work_turn',{source,kind:'assistant',length:4000}),
  ()=>call('read_work_turn',{source:'input:conversation:work:2:partial',length:4000}),
  ()=>call('read_work_turn',{source:'input:conversation:work:2:partial',kind:'assistant',length:4000}),
  c=>{const p=feedback(c);assert.equal(p.recovery.unreadSources,0);assert.equal(p.recovery.ready,false);
   assert.equal(p.draft.recoveryPending,true);assert.equal(p.recovery.nextAction,'checkpoint_work');
   assert.equal(f.main.journal.latestEntry('work-note:work:').recoveryPending,true,'complete coverage cannot promote old partial');
   return call('checkpoint_work',{note:'Final: preserve keyboard access, local only, green replaces amber, contact withdrawn.',quotes:[
    {source,quote:'FINAL_CONDITION: local only.'},{source:'current-request',quote:correction}]});},
  c=>{assert.equal(result(c).recovery.ready,true);assert.equal(feedback(c).recovery.ready,true);return finish('Recovered.');}
 ]);
 const outcome=await f.main.run('corrected',correction);assert.equal(outcome.state,'answered',JSON.stringify({outcome,lastTransport:f.main.journal.latestEntry('transport:')}));
 assert.ok(f.main.journal.entries('work-note:work:').filter(n=>n.recoveryPending).length>=2);
 assert.notEqual(f.main.journal.latestEntry('work-note:work:').id,candidate.id);
 const count=f.faux.state.callCount;await f.reopen();assert.equal(f.main.status().historyRecovery.ready,true);
 assert.deepEqual(await f.main.run('corrected',correction),outcome);assert.equal(f.faux.state.callCount,count);
});
