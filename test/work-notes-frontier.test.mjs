import test from 'node:test';
import assert from 'node:assert/strict';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {workContinuity} from '../src/runtime/main/work-continuity.ts';
import {workingNotes} from '../src/runtime/context/work-notes.ts';
const authority={publicationHistory:()=>[]};
function setup(t){
 const journal=new MainJournal(':memory:',{id:'test',provider:'test',model:'test',expiresAt:Date.now()+60000,maxCalls:1});t.after(()=>journal.close());
 const add=(id,message)=>{journal.beginInput('conversation:work:1',id,message);journal.fixed('outcome:conversation:work:1:'+id,{state:'answered',message:'historical'});};
 add('large','Keep local.\n'+'Reference text. '.repeat(3500));add('current','Keep originals.');
 let current=workContinuity(journal,authority,{workId:'work',revision:2},{});
 const source='input:conversation:work:1:current';
 const notes=workingNotes({journal,binding:{workId:'work',revision:1},view:()=>current,currentSource:()=>source,guard:()=>{}});
 const tool=(name,args,taskId)=>notes.extension.tools.find(t=>t.name===name).execute(args,{taskId});
 return {journal,notes,tool,source,get view(){return current;},set view(v){current=v;},refresh(){current=workContinuity(journal,authority,{workId:'work',revision:2},{});}};
}
test('a revoked ready note can be replaced and the ready context is injected on subsequent requests',async t=>{
 const f=setup(t),recovery=f.notes.recovery(f.view);
 const readAll=async()=>{for(const turn of f.view.turns)for(let offset=0;offset<[...turn.message].length;offset+=4000)
  await f.tool('read_work_turn',{source:turn.source,offset,length:4000},'read-'+turn.source+offset);};
 const checkpoint=id=>f.tool('checkpoint_work',{note:'Keep local and originals unchanged.',quotes:[{source:'current-request',quote:'Keep originals.'}]},id);
 await readAll();await checkpoint('first');assert.equal(recovery.status().ready,true);
 f.journal.put('input:conversation:work:1:large',{message:'Never upload.\n'+'Reference text. '.repeat(3500)});f.refresh();
 assert.equal(recovery.status().ready,false);assert.throws(()=>recovery.assertTool('edit_files'),/history-recovery-required/);
 await readAll();await checkpoint('second');assert.equal(recovery.status().ready,true);
 assert.equal(f.journal.entries('work-recovery-ready:work:1:').length,2);
 const hook=f.notes.extension.hooks[0];
 const injected=hook.handlers.beforeRequest({messages:[]});
 const payload=JSON.parse(injected.messages[0].content[0].text);
 assert.equal(payload.recovery.ready,true);assert.match(payload.recoveredContext.workingNote.note,/Keep local/);
 assert.match(JSON.stringify(payload.recoveredContext),/Keep originals/);
 const newest=f.journal.latestEntry('work-note:work:');f.journal.put('work-note:work:'+newest.id,{...newest,basis:'invalid'});
 assert.equal(recovery.status().ready,false,'an invalid newest readiness record cannot revive an older one');
});
test('pins-only projection cannot cover newly reappearing turns before the original note frontier',async t=>{
 const f=setup(t),full=f.view;
 // The note saw only the final turn; the large earlier input was unavailable then.
 const narrow={...full,turns:full.turns.slice(1)};
 narrow.text=JSON.stringify({...JSON.parse(full.text),turns:narrow.turns});narrow.status={...full.status,bytes:Buffer.byteLength(narrow.text)};
 f.view=narrow;
 await f.tool('checkpoint_work',{note:'Known current constraint only.',quotes:[{source:'current-request',quote:'Keep originals.'}]},'narrow');
 f.view=full;
 assert.equal(f.notes.project(full),full,'one visible pin cannot stand in for a source the checkpoint never saw');
 assert.throws(()=>full.assertFits(),/work-history-exceeds-context-budget/);
});

test('a new user-only recovery note does not inherit retired dependencies from suppressed old answers',async t=>{
 const f=setup(t);
 f.journal.beginInput('conversation:work:2','restated','Still keep originals.');
 const source='input:conversation:work:2:restated',binding={workId:'work',revision:2};
 const view=()=>workContinuity(f.journal,authority,{workId:'work',revision:3},{historyValid:r=>r!==1});
 const notes=workingNotes({journal:f.journal,binding,view,currentSource:()=>source,guard:()=>{},knowledgeValid:r=>r!==1});
 const recovery=notes.recovery(view());
 const tool=(name,args,id)=>notes.extension.tools.find(t=>t.name===name).execute(args,{taskId:id});
 for(const turn of view().turns)for(let offset=0;offset<[...turn.message].length;offset+=4000)
  await tool('read_work_turn',{source:turn.source,offset,length:4000},'read-'+turn.requestId+offset);
 await tool('checkpoint_work',{note:'Keep local and originals; old dependent answers are unavailable.',quotes:[
  {source:'input:conversation:work:1:large',quote:'Keep local.'},{source:'current-request',quote:'Still keep originals.'}]},'fresh');
 assert.equal(recovery.status().ready,true);
 const note=f.journal.latestEntry('work-note:work:');assert.deepEqual(note.knowledgeRevisions,[2]);
 assert.ok(note.coveredSources.includes('input:conversation:work:1:large'));
 assert.doesNotMatch(JSON.stringify(notes.project(view(),note.id,true).text),/historical-not-current-evidence/);
});

test('a checkpoint write failure leaves no note and the retry records it once without duplicates',async t=>{
 const f=setup(t),fixed=f.journal.fixed.bind(f.journal);let noteWrites=0;
 f.journal.fixed=(key,value)=>{if(key.startsWith('work-note:')&&++noteWrites===1)throw Error('injected-note-write-failure');return fixed(key,value);};
 const args={note:'Keep local and originals intact.',quotes:[{source:'input:conversation:work:1:large',quote:'local'},
  {source:'current-request',quote:'originals'}]};
 await assert.rejects(f.tool('checkpoint_work',args,'atomic'),/injected-note-write-failure/);
 assert.equal(f.journal.entries('work-note:work:').length,0);
 f.journal.fixed=fixed;
 const first=await f.tool('checkpoint_work',args,'atomic');const repeated=await f.tool('checkpoint_work',args,'atomic');
 assert.deepEqual(repeated,first);assert.equal(f.journal.entries('work-note:work:').length,1);
 const projected=f.notes.project(f.view);assert.match(projected.text,/Keep local and originals intact/);
});
