import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {projectRouteContext} from '../src/runtime/context/project-route-context.ts';
const target={id:'b',profileHash:'b'.repeat(64)};
function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-route-context-'));
  const journal=new MainJournal(join(directory,'main.sqlite'),{id:'grant',provider:'faux',model:'model',maxCalls:1,expiresAt:Date.now()+60000});
  const authority=new WorkAuthority(join(directory,'work.sqlite'));authority.create('source');
  const scope={capabilityHash:'a'.repeat(64),provider:'faux',model:'model',thinking:'high'};
  const contexts=projectRouteContext({journal,authority,directory,resolve:()=>scope});
  t.after(()=>{journal.close();authority.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-route-context-'));rmSync(directory,{recursive:true,force:true});});
  const add=(requestId,message,revision=1,workId='source')=>{
    const conversation='conversation:'+workId+':'+revision;
    journal.fixed('input:'+conversation+':'+requestId,{message});journal.beginInput(conversation,requestId,message);
    journal.fixed('outcome:'+conversation+':'+requestId,{state:'answered',message:'ASSISTANT_NOT_CONTEXT',evidence:[]});
  };
  return {directory,journal,authority,scope,contexts,add};
}
test('context references are ordered by admission, preserve complete text, and are bound to their destination',t=>{
  const f=fixture(t);f.add('first','  Keep amber.\r\nKeyboard is required.');f.add('second','Correction: green instead of amber.');f.add('current','Apply those requirements elsewhere');
  const refs=[{revision:1,requestId:'second'},{revision:1,requestId:'first'}];
  const id=f.contexts.capture({workId:'source',revision:1},'current',target,refs),packet=f.contexts.packet(id,'source',target);
  assert.deepEqual(packet.turns.map(t=>t.requestId),['first','second']);assert.equal(packet.turns[0].text,'  Keep amber.\r\nKeyboard is required.');
  assert.doesNotMatch(JSON.stringify(packet),/ASSISTANT_NOT_CONTEXT/);
  assert.equal(f.contexts.capture({workId:'source',revision:1},'current',target,[...refs].reverse()),id);
  assert.throws(()=>f.contexts.packet(id,'other',target),/binding-conflict/);
  assert.throws(()=>f.contexts.packet(id,'source',{...target,profileHash:'c'.repeat(64)}),/binding-conflict/);
});
test('invalid, duplicate, missing, current and oversized selections fail without truncating a context',t=>{
  const f=fixture(t);f.add('large','X'.repeat(40000));f.add('current','Do it');
  for(const refs of [[{revision:1,requestId:'missing'}],[{revision:1,requestId:'current'}],
    [{revision:1,requestId:'large'},{revision:1,requestId:'large'}]])
    assert.throws(()=>f.contexts.capture({workId:'source',revision:1},'current',target,refs),/invalid-project-route-context|unavailable/);
  assert.throws(()=>f.contexts.capture({workId:'source',revision:1},'current',target,[{revision:1,requestId:'large'}]),/too-large/);
  assert.equal(f.journal.entries('route-context:').length,0);
  const id=f.contexts.capture({workId:'source',revision:1},'current',target,[]);
  assert.deepEqual(f.contexts.packet(id,'source',target).turns,[]);
});
test('explicit source amendment invalidates even before a corrected message arrives',t=>{
  const f=fixture(t);f.add('first','old requirement');f.add('current','Transfer');
  const id=f.contexts.capture({workId:'source',revision:1},'current',target,[{revision:1,requestId:'first'}]);
  f.authority.amend('source',1);assert.equal(f.contexts.packet(id,'source',target).status,'unavailable');
});

function chain(t){
  const f=fixture(t),scopes=new Map([['source',f.scope]]);
  const contexts=projectRouteContext({...f,resolve:id=>{
    const scope=scopes.get(id);if(!scope)throw Error('not-admitted');return scope;
  }});
  const attach=(workId,project,sourceWorkId,contextId,requestId,message)=>{
    f.authority.create(workId);scopes.set(workId,{...f.scope,project,inbound:{id:contextId,sourceWorkId,requestId}});
    f.add(requestId,message,1,workId);
  };
  return {...f,contexts,scopes,attach};
}
test('multi-hop selection carries only previously transferred originals, with distinct provenance and canonical order',t=>{
  const f=chain(t),c={id:'c',profileHash:'c'.repeat(64)},d={id:'d',profileHash:'d'.repeat(64)};
  f.add('same','  A ORIGINAL\r\nKeep the keyboard.  ');f.add('private','NEVER_SELECTED_PRIVATE');f.add('ab','Apply this in B');
  const ab=f.contexts.capture({workId:'source',revision:1},'ab',target,[{revision:1,requestId:'same'}]);
  f.attach('b',target,'source',ab,'forwarded-ab','Apply this in B');
  f.add('same','B CORRECTION: green, not amber.',1,'b');f.add('bc','Continue in C',1,'b');
  const list=f.contexts.list('b','bc');
  assert.deepEqual(list.items.map(x=>[x.sourceWorkId??'b',x.requestId]),[['source','same'],['source','ab'],['b','same']]);
  assert.doesNotMatch(JSON.stringify(list),/NEVER_SELECTED_PRIVATE|ASSISTANT_NOT_CONTEXT|forwarded-ab/);
  const selected=[{revision:1,requestId:'same'},{sourceWorkId:'source',revision:1,requestId:'same'}];
  const bc=f.contexts.capture({workId:'b',revision:1},'bc',c,selected);
  assert.equal(f.contexts.capture({workId:'b',revision:1},'bc',c,[...selected].reverse()),bc);
  const packet=f.contexts.packet(bc,'b',c);
  assert.deepEqual(packet.turns.map(x=>[x.sourceWorkId??'b',x.text]),[['source','  A ORIGINAL\r\nKeep the keyboard.  '],['b','B CORRECTION: green, not amber.']]);
  f.attach('c',c,'b',bc,'forwarded-bc','Continue in C');f.add('cd','Continue in D',1,'c');
  const cd=f.contexts.capture({workId:'c',revision:1},'cd',d,[{sourceWorkId:'source',revision:1,requestId:'same'},{sourceWorkId:'b',revision:1,requestId:'same'}]);
  assert.deepEqual(f.contexts.packet(cd,'c',d).turns.map(x=>x.sourceWorkId),['source','b']);
  assert.doesNotMatch(JSON.stringify(f.contexts.packet(cd,'c',d)),/NEVER_SELECTED_PRIVATE|ASSISTANT_NOT_CONTEXT/);
});
test('forged ancestor refs, local aliases and omitted original constraints cannot expand a handoff',t=>{
  const f=chain(t),c={id:'c',profileHash:'c'.repeat(64)};
  f.add('kept','Visible');f.add('private','Private');f.add('ab','Go B');
  const ab=f.contexts.capture({workId:'source',revision:1},'ab',target,[{revision:1,requestId:'kept'}]);
  f.attach('b',target,'source',ab,'forwarded','Go B');f.add('local','Local condition',1,'b');f.add('bc','Go C',1,'b');
  for(const refs of [
    [{sourceWorkId:'source',revision:1,requestId:'private'}],
    [{sourceWorkId:'unrelated',revision:1,requestId:'kept'}],
    [{revision:1,requestId:'kept'}],
    [{revision:1,requestId:'forwarded'}],
    [{revision:1,requestId:'local'},{sourceWorkId:'b',revision:1,requestId:'local'}],
    [null],[{sourceWorkId:7,revision:1,requestId:'kept'}]
  ])assert.throws(()=>f.contexts.capture({workId:'b',revision:1},'bc',c,refs),/invalid-project-route-context|unavailable/);
  const id=f.contexts.capture({workId:'b',revision:1},'bc',c,[{sourceWorkId:'source',revision:1,requestId:'ab'}]);
  assert.equal(f.contexts.packet(id,'b',c).turns[0].text,'Go B');
});
test('an ancestor correction invalidates all dependent hops but keeps later direct user turns selectable',t=>{
  const f=chain(t),c={id:'c',profileHash:'c'.repeat(64)};
  f.add('kept','REVOKABLE');f.add('ab','Go B');
  const ab=f.contexts.capture({workId:'source',revision:1},'ab',target,[{revision:1,requestId:'kept'}]);
  f.attach('b',target,'source',ab,'forwarded','Go B');f.add('local','Still current local condition',1,'b');f.add('bc','Go C',1,'b');
  const bc=f.contexts.capture({workId:'b',revision:1},'bc',c,[{sourceWorkId:'source',revision:1,requestId:'kept'}]);
  f.authority.amendContext('source',1,'automatic-only');assert.equal(f.contexts.packet(bc,'b',c).status,'current');
  f.authority.amend('source',2);
  const packet=f.contexts.packet(bc,'b',c);assert.equal(packet.status,'unavailable');assert.deepEqual(packet.turns,[]);
  const list=f.contexts.list('b','bc');assert.deepEqual(list.items.map(x=>x.requestId),['local']);assert.doesNotMatch(JSON.stringify(list),/REVOKABLE|Go B/);
  assert.throws(()=>f.contexts.capture({workId:'b',revision:1},'bc',c,[{sourceWorkId:'source',revision:1,requestId:'kept'}]),/unavailable/);
  const fresh=f.contexts.capture({workId:'b',revision:1},'bc',c,[{revision:1,requestId:'local'}]);
  assert.equal(f.contexts.packet(fresh,'b',c).status,'current');
});

test('withdrawing the receiving copy does not reintroduce it under its ancestor identity',t=>{
  const f=chain(t),c={id:'c',profileHash:'c'.repeat(64)};
  f.add('kept','UPSTREAM_REQUIREMENT');f.add('ab','FORWARDED_ORIGINAL');
  const ab=f.contexts.capture({workId:'source',revision:1},'ab',target,[{revision:1,requestId:'kept'}]);
  f.attach('b',target,'source',ab,'forwarded','FORWARDED_ORIGINAL');f.add('local','Independent local constraint',1,'b');f.add('bc','Go C',1,'b');
  const access={file:join(f.directory,'memory.sqlite'),scopes:['b'],dataClasses:['private']};f.scopes.get('b').memory=access;
  const memory=new ContextMemory(access.file);
  const record={id:'received',expectedVersion:0,scope:'b',kind:'fact',title:'Received input',statement:'FORWARDED_ORIGINAL',conditions:'Fixture',topics:[],
    origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'main:'+digest(f.directory)+':input:conversation:b:1:forwarded',
      hash:digest('FORWARDED_ORIGINAL'),quote:'FORWARDED_ORIGINAL'},reason:'fixture'};
  try{
    memory.write('seed',record,access);f.journal.put('memory-view:conversation:b:1',memory.snapshot(access));
    assert.equal(f.contexts.packet(ab,'source',target,'b').status,'current');
    assert.throws(()=>f.contexts.packet(ab,'source',target,'source'),/binding-conflict/);
    memory.write('independent',{...record,id:'independent',statement:'Independent local constraint',title:'Other condition',
      source:{...record.source,ref:'main:'+digest(f.directory)+':input:conversation:b:1:local',hash:digest('Independent local constraint'),quote:'Independent local constraint'}},access);
    assert.equal(f.contexts.packet(ab,'source',target,'b').status,'current','additive unrelated memory does not revoke the received context');
    const bc=f.contexts.capture({workId:'b',revision:1},'bc',c,[{sourceWorkId:'source',revision:1,requestId:'kept'}]);
    memory.write('withdraw',{...record,expectedVersion:1,status:'retracted',reason:'withdraw receiving copy'},access);
    assert.equal(f.contexts.packet(ab,'source',target).status,'current','original source was not changed');
    assert.equal(f.contexts.packet(ab,'source',target,'b').status,'unavailable','receiving view is withdrawn even when the original remains valid');
    assert.equal(f.contexts.packet(bc,'b',c).status,'unavailable');
    const list=f.contexts.list('b','bc');assert.deepEqual(list.items.map(x=>x.requestId),['local']);
    assert.doesNotMatch(JSON.stringify(list),/UPSTREAM_REQUIREMENT|FORWARDED_ORIGINAL/);
    assert.throws(()=>f.contexts.capture({workId:'b',revision:1},'bc',c,[{sourceWorkId:'source',revision:1,requestId:'kept'}]),/unavailable/);
  }finally{memory.close();}
});
