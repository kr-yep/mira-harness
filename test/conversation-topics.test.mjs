import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {ConversationTopics} from '../src/runtime/main/conversation-topics.ts';
const access={scopes:['project:mira']};
const source={ref:'main:host:input:conversation:one:1:request',hash:createHash('sha256').update('比較主題整理和記憶成本').digest('hex'),quote:'比較主題整理和記憶成本'};
const input={id:'passage-one',expectedVersion:0,scope:'project:mira',source,topics:['記憶','成本'],reason:'The user discussed both subjects'};
function setup(t){
 const root=mkdtempSync(join(tmpdir(),'mira-topics-')),file=join(root,'topics.sqlite'),handles=[];
 const open=()=>{const store=new ConversationTopics(file,{verifySource:candidate=>candidate.ref===source.ref&&candidate.hash===source.hash&&candidate.quote===source.quote});handles.push(store);return store;};
 t.after(()=>{for(const store of handles)store.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-topics-'));rmSync(root,{recursive:true,force:true});});
 return {open};
}

test('one exact source links to multiple topics; correction replaces membership while preserving source and history',t=>{
 const store=setup(t).open();assert.deepEqual(store.setTopics('first',input,access),{id:input.id,version:1});
 assert.equal(store.find(access,{topic:'記憶'}).total,1);assert.equal(store.find(access,{topic:'成本'}).total,1);
 const current=store.get(input.id,access);assert.equal(current.version,1);assert.deepEqual(current.source,source);
 store.setTopics('correct',{...input,expectedVersion:1,topics:['資訊分類'],reason:'Corrected classification'},access);
 assert.equal(store.find(access,{topic:'記憶'}).total,0);assert.equal(store.find(access,{topic:'資訊分類'}).total,1);
 const history=store.history(input.id,access);assert.equal(history.total,2);assert.deepEqual(history.items.map(r=>r.version),[1,2]);
 assert.deepEqual(history.items[0].topics,['記憶','成本']);assert.deepEqual(store.get(input.id,access).source,source);
});

test('replay survives reopen and later corrections; operation conflict and stale updates cannot change state',t=>{
 const f=setup(t);let store=f.open();store.setTopics('first',input,access);store.close();store=f.open();
 const second=f.open();store.setTopics('second',{...input,expectedVersion:1,topics:['新主題']},access);
 assert.deepEqual(second.setTopics('first',input,access),{id:input.id,version:1});
 assert.throws(()=>second.setTopics('first',{...input,topics:['衝突']},access));
 assert.throws(()=>second.setTopics('stale',{...input,expectedVersion:1,topics:['過期']},access));
 assert.deepEqual(store.get(input.id,access).topics,['新主題']);assert.equal(store.history(input.id,access).total,2);
});

test('scope checks apply to search, direct read, history, writes and idempotent receipts',t=>{
 const store=setup(t).open(),other={scopes:['project:other']};store.setTopics('first',input,access);
 assert.equal(store.find(other).total,0);assert.throws(()=>store.get(input.id,other));assert.throws(()=>store.history(input.id,other));
 assert.throws(()=>store.setTopics('first',input,other));assert.throws(()=>store.setTopics('escape',{...input,id:'escape'},other));
 assert.throws(()=>store.setTopics('move',{...input,expectedVersion:1,scope:'project:other'}, {scopes:['project:mira','project:other']}));
 assert.equal(store.get(input.id,access).scope,'project:mira');
});

test('host verifies exact source before capture; later classification cannot replace that immutable source',t=>{
 const store=setup(t).open();
 assert.throws(()=>store.setTopics('forged',{...input,source:{...source,quote:'invented source'}},access));
 assert.equal(store.find(access).total,0);store.setTopics('first',input,access);
 assert.throws(()=>store.setTopics('replace',{...input,expectedVersion:1,source:{...source,ref:'other-ref'}},access));
 assert.equal(store.get(input.id,access).version,1);
});

test('clearing topics removes active membership without deleting the original source or version history',t=>{
 const store=setup(t).open();store.setTopics('first',input,access);
 store.setTopics('clear',{...input,expectedVersion:1,topics:[],reason:'Remove the mistaken classification'},access);
 assert.equal(store.find(access).total,0);assert.deepEqual(store.get(input.id,access).topics,[]);assert.equal(store.history(input.id,access).total,2);
});

test('metadata-only pagination is deterministic and handles Chinese and literal punctuation without SQL wildcard expansion',t=>{
 const store=setup(t).open();for(let n=0;n<23;n++)store.setTopics('op-'+n,{...input,id:'id-'+String(n).padStart(2,'0'),topics:[n===7?'100%':['主題甲','主題乙'][n%2]]},access);
 const first=store.find(access,{limit:20}),second=store.find(access,{offset:first.nextOffset,limit:20});
 assert.equal(first.total,23);assert.equal(first.items.length,20);assert.equal(second.items.length,3);assert.equal(second.nextOffset,null);
 assert.equal(new Set([...first.items,...second.items].map(r=>r.id)).size,23);
 assert.equal(store.find(access,{query:'%'}).total,1);assert.equal(store.find(access,{query:'主題'}).total,22);
 for(const record of first.items){assert.equal(record.sourceRef,source.ref);assert.ok(!('source' in record));assert.ok(!('quote' in record));}
 for(const options of [{offset:-1},{limit:0},{limit:41},{offset:0.5}])assert.throws(()=>store.find(access,options));
 assert.throws(()=>store.find({scopes:[]}));
});

test('invalid JSON-shaped inputs leave no partial record or operation; corrected use of the same operation can succeed',t=>{
 const store=setup(t).open();
 for(const change of [{id:7},{expectedVersion:'0'},{topics:[4]},{topics:['記憶','記憶']},{topics:[' ']},{source:{...source,hash:'not-a-hash'}},{reason:''}]){
   assert.throws(()=>store.setTopics('attempt',{...input,...change},access));assert.equal(store.find(access).total,0);
 }
 assert.deepEqual(store.setTopics('attempt',input,access),{id:input.id,version:1});
});
