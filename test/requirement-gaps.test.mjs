import test from 'node:test';
import assert from 'node:assert/strict';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {workContinuity,historicalTurnIndex,contiguousUserQuote} from '../src/runtime/main/work-continuity.ts';
import {historyRedaction,RETIRED_SOURCE_MARKER} from '../src/runtime/context/history-redaction.ts';
const journal=t=>{const j=new MainJournal(':memory:',{id:'test',provider:'test',model:'test',expiresAt:Date.now()+60000,maxCalls:1});t.after(()=>j.close());return j;};
const binding={workId:'work',revision:1};

test('a suppressed continuation proposal marks the next assent even when the original input had no outcome',t=>{
 const j=journal(t),put=(id,message,outcome,continuation=false)=>{
  j.fixed('input:conversation:work:1:'+id,{message});j.fixed('accepted:conversation:work:1:'+id,{accepted:true});
  if(outcome)j.fixed('outcome:conversation:work:1:'+id,outcome);
  if(continuation)j.fixed('continuation-input:work:'+id,{rootRequestId:'user'});
 };
 put('user','Inspect the project.');put('continued','[host continuation]',{state:'answered',message:'May I delete legacy/?'},true);put('assent','好');
 const view=workContinuity(j,{publicationHistory:()=>[]},{workId:'work',revision:2},{historyValid:()=>false});
 assert.equal(view.turns.at(-1).precedingReplyOmitted,true);
 assert.equal(view.allowsUserQuote(view.turns.at(-1).source,'好'),true,'literal provenance is not proof of an assent interpretation');
 assert.match(view.text,/precedingReplyOmitted/);
});

test('a clean later withdrawal keeps the turn redacted and redaction internals stay off prompt',t=>{
 const j=journal(t),message='French replies, but keep files unchanged. Retire color preference. Keep keyboard access.';
 j.beginInput('conversation:work:1','one',message);
 const namespace='main:test:',ref=namespace+'input:conversation:work:1:one';
 const sources=['French','Retire color preference.'].map(quote=>({kind:'user-message',ref,hash:digest(message),quote}));
 const snapshots=n=>({memory:{hash:'new',entries:[]},sourceNamespace:namespace,invalidatedSources:()=>sources.slice(0,n)});
 // A minimal incompatible memory receipt activates source-bound filtering.
 j.fixed('memory-view:conversation:work:1',{hash:'old'});
 const a=workContinuity(j,{publicationHistory:()=>[]},{workId:'work',revision:2},snapshots(1));
 const b=workContinuity(j,{publicationHistory:()=>[]},{workId:'work',revision:2},snapshots(2));
 assert.equal(a.status.redactedTurns,1);assert.equal(b.status.redactedTurns,1);
 assert.doesNotMatch(b.text,/French|Retire color/);assert.match(b.text,/Keep keyboard access/);
 const redacted=historyRedaction([{revision:1,requestId:'one',message}],sources,'work',namespace)({revision:1,requestId:'one',message});
 const projected=historicalTurnIndex([{...redacted,source:ref,revision:1,requestId:'one',origin:'user',delivery:'unfinished'}])[0];
 for(const key of ['sourceHash','omittedRanges','retainedRanges','residueRanges'])assert.equal(key in projected,false);
});

const source='input:conversation:work:1:one',namespace='main:test:';
const turn=message=>({source,revision:1,requestId:'one',origin:'user',message});
test('quote checks preserve literal provenance across missing antecedents without admitting withdrawn text or cross-gap owners',()=>{
 const first=turn('Keep files. Retire French preference. Stay offline.');
 const redactor=historyRedaction([first],[{kind:'user-message',ref:namespace+source,hash:digest(first.message),quote:'French'}],'work',namespace);
 const changed={...first,...redactor(first),precedingReplyOmitted:true};
 assert.equal(contiguousUserQuote(changed,'Keep files.'),true);assert.equal(contiguousUserQuote(changed,'Stay offline.'),true);
 assert.equal(contiguousUserQuote(changed,RETIRED_SOURCE_MARKER),false);
 assert.equal(contiguousUserQuote(changed,changed.message),false);
 assert.equal(contiguousUserQuote(changed,'French'),false);
 assert.equal(contiguousUserQuote(changed,first.message),false,'a partly withdrawn full owner input remains unavailable');
 assert.equal(contiguousUserQuote({...turn('Keep all files local.'),precedingReplyOmitted:true},'Keep all files local.'),true);
 assert.equal(contiguousUserQuote(turn(RETIRED_SOURCE_MARKER),RETIRED_SOURCE_MARKER),false);
});
