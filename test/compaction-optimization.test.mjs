import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareSourceCompaction} from '../src/pi/pi-source-compaction.mjs';
import {sourceIndex} from '../src/pi/pi-context.mjs';
import {CARD_KIND,makeWorkCard,stateBasis} from '../src/pi/pi-working-state.mjs';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {workContinuity} from '../src/runtime/main/work-continuity.ts';
import {workingNotes} from '../src/runtime/context/work-notes.ts';

test('compaction preserves pinned inputs and admission order across equal-size escaped UTF8 records',()=>{
  const branch=[],add=value=>{const e={id:'e'+String(branch.length).padStart(5,'0'),parentId:branch.at(-1)?.id??null,...value};branch.push(e);return e;};
  const first=add({type:'message',message:{role:'user',content:'Keep local; no new authority.'}});
  for(let i=0;i<90;i++){
    add({type:'message',message:{role:'assistant',content:[{type:'text',text:'Proposal '+i}]}});
    add({type:'message',message:{role:'user',content:String(i).padStart(2,'0')+': '+('中😀\"\\\n\u202e'.repeat(50))}});
  }
  const last=branch.at(-1),index=sourceIndex('s',branch),ref=id=>[...index.sources.values()].find(s=>s.entryId===id).ref;
  add({type:'custom',customType:CARD_KIND,data:makeWorkCard('s',branch,index,stateBasis('s',branch),{
    focus:{text:'Keep original scope.',refs:[ref(first.id)]},pending:[{text:'Read current data.',refs:[ref(last.id)]}],blockers:[],nextStep:'Review originals.'})});
  const before=structuredClone(branch);
  for(const maxSummaryBytes of [6000,12000,24000]){
    const result=prepareSourceCompaction('s',branch,{maxSummaryBytes});
    if(!result.ready){assert.equal(result.reason,'required-source-spine-too-large');continue;}
    assert.equal(result.summaryBytes,Buffer.byteLength(result.summary));assert.ok(result.summaryBytes<=maxSummaryBytes);
    const packet=JSON.parse(result.summary),rows=packet.archivedInputs.rows;
    assert.ok(packet.priorInputs.some(p=>p.entryId===first.id));assert.ok(packet.priorInputs.some(p=>p.entryId===last.id));
    assert.deepEqual(rows.map(r=>Number(r[0].slice(1))),rows.map(r=>Number(r[0].slice(1))).sort((a,b)=>a-b));
    assert.ok(rows.length>0);assert.equal(rows[0][0],'e00002','equal-size eviction retains stable admission order');
  }
  assert.deepEqual(branch,before);
});

test('working-note projection uses exact JSON UTF8 caps across counter and row boundaries',async t=>{
  const journal=new MainJournal(':memory:',{id:'test',provider:'test',model:'test',expiresAt:Date.now()+60000,maxCalls:1});t.after(()=>journal.close());
  for(let i=0;i<100;i++){
    journal.beginInput('conversation:work:1','r'+i,String(i).padStart(3,'0')+': '+('中😀\"\\\n\t'.repeat(55)));
    journal.fixed('outcome:conversation:work:1:r'+i,{state:'answered',message:'Historical response.'});
  }
  const view=workContinuity(journal,{publicationHistory:()=>[]},{workId:'work',revision:2},{});
  const notes=workingNotes({journal,binding:{workId:'work',revision:1},view:()=>view,currentSource:()=>view.turns.at(-1).source,guard:()=>{}});
  await notes.extension.tools.find(t=>t.name==='checkpoint_work').execute({note:'Keep exact originals.',quotes:[{source:'current-request',quote:'099:'}]},{taskId:'note'});
  const before=structuredClone(view.turns);
  for(const cap of [5000,12000,24000,49152]){
    const atLimit=maxBytes=>notes.project({...view,status:{...view.status,maxBytes}},undefined,true);
    const result=atLimit(cap);assert.equal(result.status.bytes,Buffer.byteLength(result.text));
    const parsed=JSON.parse(result.text);assert.match(JSON.stringify(parsed.workingNote.quotes),/099:/);
    const archived=parsed.turns.filter(t=>t.archivedInput);assert.ok(archived.length>0);
    assert.deepEqual(archived.map(t=>t.requestId),view.turns.slice(0,archived.length).map(t=>t.requestId));
    if(result.status.bytes<=cap){
      assert.doesNotThrow(()=>result.assertFits());
      const exact=atLimit(result.status.bytes);assert.equal(exact.text,result.text);
      const below=atLimit(result.status.bytes-1);
      assert.equal(below.status.bytes,Buffer.byteLength(below.text));
      assert.ok(below.status.bytes<=result.status.bytes-1||below.status.evictedUserTurns===100);
    }else assert.throws(()=>result.assertFits(),/work-history-exceeds-context-budget/);
  }
  assert.deepEqual(view.turns,before);
});
