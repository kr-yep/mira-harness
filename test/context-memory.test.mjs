import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {ContextMemory,assertMemoryLocation,memoryViewExtends} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const access={scopes:['user:owner','project:mira'],dataClasses:['public','private']};
const record=(extra={})=>({id:'language',expectedVersion:0,scope:'user:owner',kind:'preference',title:'回覆語言',statement:'使用繁體中文',conditions:'一般回覆；指定英文時除外',topics:['語言'],
  origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'input:one',hash:digest('用繁體中文'),quote:'用繁體中文'},reason:'使用者明示',...extra});
function fixture(t){const root=mkdtempSync(join(tmpdir(),'mira-context-memory-')),file=join(root,'memory.sqlite'),store=new ContextMemory(file);
  t.after(()=>{store.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-context-memory-'));rmSync(root,{recursive:true,force:true});});return {root,file,store};}
test('cached scopes see local writes, retractions, and another connection’s commit',t=>{
  const {file,store}=fixture(t),other=new ContextMemory(file);
  const reordered={scopes:[...access.scopes].reverse(),dataClasses:['private','public','private']};
  try{
    const empty=store.snapshot(access);assert.deepEqual(store.snapshot(reordered),empty);
    const first=store.write('create',record(),access,empty.hash);
    assert.deepEqual(store.snapshot(reordered),first.view);
    assert.notEqual(first.view.hash,empty.hash);
    store.search(access).items[0].topics.push('changed by caller');
    store.obligations(access)[0].source.quote='changed by caller';
    assert.deepEqual(store.snapshot(access),first.view);
    const retracted=store.ownerEdit('retract','language',{remove:true},access,1);
    assert.deepEqual(store.snapshot(reordered),retracted.view);
    assert.equal(store.search(access).total,0);assert.equal(retracted.view.entries[0].version,2);
    const external=other.write('external',record({id:'external',dataClass:'public'}),access);
    assert.deepEqual(store.snapshot(access),external.view);
    assert.deepEqual(store.search({...access,dataClasses:['public']}).items.map(r=>r.id),['external']);
  }finally{other.close();}
});
test('memory discovery separates scopes, privacy and candidates while source bodies stay deferred',t=>{
  const f=fixture(t);f.store.write('one',record(),access);
  f.store.write('two',record({id:'facts',kind:'fact',scope:'project:mira',statement:'private detail marker',topics:['代理','研究']}),access);
  f.store.write('three',record({id:'guess',origin:'assistant-inference',status:'candidate'}),access);
  const index=f.store.search(access,'代理');assert.equal(index.total,1);assert.equal(index.items[0].id,'facts');
  assert.ok(!JSON.stringify(index).includes('private detail marker'));assert.equal(f.store.get('facts',access).statement,'private detail marker');
  assert.equal(f.store.search(access,'').total,2);assert.equal(f.store.search(access,'',0,20,true).total,3);
  assert.equal(f.store.search({scopes:['project:other'],dataClasses:['private']},'').total,0);
  assert.equal(f.store.search({...access,dataClasses:['public']},'').total,0);
  assert.throws(()=>f.store.get('language',{...access,dataClasses:['public']}),/not-in-scope/);
  assert.deepEqual(f.store.obligations(access).map(item=>item.id),['language']);
});
test('CAS, exact operation replay and history preserve newer corrections and retraction',t=>{
  const f=fixture(t),first=f.store.write('create',record(),access);
  const updated=record({expectedVersion:1,statement:'一般用繁中，摘要可用英文',reason:'補充例外'});f.store.write('change',updated,access);
  assert.deepEqual(f.store.write('create',record(),access),first);assert.equal(f.store.get('language',access).version,2);
  assert.throws(()=>f.store.write('conflict',updated,access),/stale-memory-version/);
  assert.throws(()=>f.store.write('create',record({statement:'silent overwrite'}),access),/operation-conflict/);
  f.store.write('withdraw',record({expectedVersion:2,status:'retracted',reason:'使用者撤回'}),access);
  assert.equal(f.store.search(access,'').total,0);assert.throws(()=>f.store.get('language',access),/not-in-scope/);
  const exported=f.store.export(access);assert.equal(exported.records[0].versions.length,3);assert.equal(exported.records[0].current.status,'retracted');
  assert.equal(f.store.version('language',1,access).source.quote,'用繁體中文');
});
test('external evidence cannot activate or replace direct user memory, or move it into another privacy/scope',t=>{
  const f=fixture(t);f.store.write('one',record(),access);
  assert.throws(()=>f.store.write('two',record({id:'external',origin:'source-observation',source:{kind:'source-excerpt',ref:'source-one',hash:digest('document'),quote:'document'}}),access),/requires-review/);
  assert.throws(()=>f.store.write('three',record({expectedVersion:1,origin:'assistant-inference',status:'candidate'}),access),/cannot-replace-user/);
  for(const change of [{scope:'project:mira'},{dataClass:'public'}])assert.throws(()=>f.store.write('move',record({expectedVersion:1,...change}),access),/scope-change-denied/);
});
test('a concurrent change cannot be silently acknowledged by another memory write',t=>{
  const f=fixture(t),other=new ContextMemory(f.file);const previous=f.store.fingerprint(access);
  try{other.write('other',record(),access);}finally{other.close();}
  assert.throws(()=>f.store.write('mine',record({id:'second'}),access,previous),/view-changed/);
  const receipt=f.store.write('mine',record({id:'second'}),access,f.store.fingerprint(access));assert.equal(receipt.viewHash,f.store.fingerprint(access));
});

test('dependency manifests distinguish additive scoped memory from changed, removed, or narrowed records',t=>{
 const f=fixture(t),empty=f.store.snapshot(access);const receipt=f.store.write('one',record(),access),one=f.store.snapshot(access);
 assert.deepEqual(receipt.view,one);assert.equal(one.hash,f.store.fingerprint(access));assert.ok(!JSON.stringify(one).includes('使用繁體中文'));
 assert.equal(memoryViewExtends(empty,one),true);assert.equal(memoryViewExtends({hash:empty.hash},one),false);
 f.store.write('two',record({id:'second',kind:'fact'}),access);const two=f.store.snapshot(access);
 assert.equal(memoryViewExtends(one,two),true);assert.equal(memoryViewExtends(two,one),false);
 assert.equal(memoryViewExtends(one,f.store.snapshot({...access,dataClasses:['public']})),false);
 f.store.write('edit',record({expectedVersion:1,statement:'使用英文'}),access);
 assert.equal(memoryViewExtends(one,f.store.snapshot(access)),false);
 assert.equal(memoryViewExtends(empty,f.store.snapshot(access)),false);
 assert.equal(memoryViewExtends({...one,hash:'different',entries:[{...one.entries[0],hash:'tampered'}]},two),false);
});
test('obligations fail explicitly rather than truncate, and memory files cannot be model-writable',t=>{
  const f=fixture(t);f.store.write('one',record(),access);assert.throws(()=>f.store.obligations(access,1),/exceed-context-budget/);
  const workspace=join(f.root,'workspace');mkdirSync(workspace);
  assert.throws(()=>assertMemoryLocation(join(workspace,'memory.sqlite'),workspace),/outside-workspace/);
});
