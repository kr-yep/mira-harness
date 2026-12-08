import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {KnowledgeTools} from '../src/runtime/knowledge/knowledge-tools.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-input-knowledge-'));
  const grant={id:'test',provider:'faux',model:'faux-1',maxCalls:1,expiresAt:Date.now()+600000};
  let journal=new MainJournal(join(root,'journal.sqlite'),grant),hook;
  const files=new Map([['a.txt',Buffer.from('\ufeffalpha 原始\r\nsecond\r\n')],['b.txt',Buffer.from('beta sibling secret\n')]]),admitted=new Set(['a.txt']);
  const workspace={knowledgeSourceAllowed:path=>admitted.has(path),knowledgeSource:path=>{
    if(!admitted.has(path))throw Error('workspace-path-outside-scope');
    const bytes=files.get(path);hook?.(path);if(!bytes)throw Error('workspace-file-missing');
    return {bytes,hash:createHash('sha256').update(bytes).digest('hex')};}};
  const options={directory:root,storeDirectory:join(root,'input-store'),shared:true,projectId:'project',binding:{workId:'work',revision:1},workspace,guard:()=>{},bindingGuard:()=>{},currentRequest:()=> 'request',dependencyNamespace:'input',readOnlyToolPrefix:'input'};
  const make=(extra={})=>new KnowledgeTools({...options,journal,...extra});
  const tools=make();
  const seed=(sourceId='a',path='a.txt',datasetId='d')=>tools.base.register({datasetId,sourceId,path,bytes:files.get(path)});
  const call=async(adapter,name,args={})=>JSON.parse((await adapter.extension().tools.find(tool=>tool.name===name).execute(args)).output[0].text);
  t.after(()=>{journal.close();rmSync(root,{recursive:true,force:true});});
  return {root,files,admitted,tools,make,seed,call,setHook:value=>{hook=value;},get journal(){return journal;},reopen(){journal.close();journal=new MainJournal(join(root,'journal.sqlite'),grant);return make();}};
}

test('opt-in read-only tools and namespace leave legacy names, keys and receipts unchanged',async t=>{
  const f=fixture(t);f.seed();
  assert.deepEqual(f.tools.extension().tools.map(t=>t.name),['input_catalog','input_list','input_search','input_read']);
  const legacy=f.make({dependencyNamespace:undefined,readOnlyToolPrefix:undefined,shared:false,storeDirectory:join(f.root,'legacy')});
  assert.deepEqual(legacy.extension().tools.map(t=>t.name),['knowledge_register','knowledge_search','knowledge_list','knowledge_withdraw','knowledge_rebuild']);
  await f.call(legacy,'knowledge_register',{datasetId:'legacy',sourceId:'a',path:'a.txt'});
  const deps=f.journal.entries('knowledge-dependency:conversation:work:1:');assert.equal(deps.length,1);assert.equal('dependencyNamespace' in deps[0],false);assert.equal('store' in deps[0],false);
  const r=await f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'});
  assert.equal(f.journal.entries('knowledge-dependency:input:conversation:work:1:').length,1);
  assert.throws(()=>legacy.evidence(r.receiptId),/invalid-knowledge-evidence/);
  f.files.set('a.txt',Buffer.from('changed'));
  // A fresh namespace with no reads does not ingest the ordinary KB's dependency.
  const empty=f.make({dependencyNamespace:'other',readOnlyToolPrefix:'other'});assert.equal(empty.valid(1),true);
  const next=f.make({binding:{workId:'work',revision:2},dependencyNamespace:'other',readOnlyToolPrefix:'other'});next.inherit([1]);assert.equal(next.valid(2),true);
  for(const extra of [{dependencyNamespace:''},{dependencyNamespace:'bad:key'},{readOnlyToolPrefix:'knowledge'},{shared:false},{dependencyNamespace:undefined}])assert.throws(()=>f.make(extra),/invalid-knowledge|requires-isolated/);
});

test('paged exact raw source reads preserve BOM, CRLF, hash and scoped source identity',async t=>{
  const f=fixture(t);f.seed();const raw=f.files.get('a.txt').toString('utf8');let offset=0,assembled='',pages=[];
  do{const r=await f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a',offset,chars:3});pages.push(r);assembled+=r.text;offset=r.nextOffset;}while(offset!==null);
  assert.equal(assembled,raw);assert.ok(assembled.startsWith('\ufeff'));assert.ok(assembled.includes('\r\n'));assert.equal(pages[0].totalChars,raw.length);
  for(const r of pages){assert.equal(r.hash,createHash('sha256').update(f.files.get('a.txt')).digest('hex'));assert.equal(r.source.sourceId,'a');f.tools.evidence(r.receiptId);assert.equal(r.protocol,undefined);}
  assert.equal((await f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a',offset:raw.length})).text,'');
  for(const offset of [-1,0.5,raw.length+1,Number.MAX_SAFE_INTEGER+1])await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a',offset}),/invalid-input-read/);
  for(const chars of [0,16001,0.5])await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a',chars}),/invalid-input-read/);
});

test('catalog/list/search hide denied siblings, missing and withdrawn inputs',async t=>{
  const f=fixture(t);f.seed();f.seed('b','b.txt','private');f.seed('withdrawn','a.txt');f.tools.base.withdraw('d','withdrawn','host withdrawal');
  assert.deepEqual((await f.call(f.tools,'input_catalog')).datasets,[{datasetId:'d',sourceCount:1}]);
  assert.deepEqual((await f.call(f.tools,'input_list',{datasetId:'d'})).sources.map(s=>s.sourceId),['a']);
  assert.equal((await f.call(f.tools,'input_search',{datasetId:'private',query:'secret'})).noAnswer,true);
  assert.equal((await f.call(f.tools,'input_search',{datasetId:'d',query:'alpha'})).hits[0].sourceId,'a');
  for(const [datasetId,sourceId] of [['private','b'],['d','withdrawn'],['d','draft'],['d','unknown']])await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId,sourceId}),/not-readable/);
  f.files.delete('a.txt');await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'}),/not-readable/);
  assert.deepEqual((await f.call(f.tools,'input_list',{datasetId:'d'})).sources,[]);
  assert.deepEqual((await f.call(f.tools,'input_catalog')).datasets,[]);
});

test('read depends only on its source; catalog invalidates on admitted addition',async t=>{
  const f=fixture(t);f.seed();const r=await f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'});
  f.seed('b','b.txt');f.admitted.add('b.txt');assert.equal(f.tools.valid(1),true);f.tools.evidence(r.receiptId);
  const catalog=await f.call(f.tools,'input_catalog');f.files.set('c.txt',Buffer.from('new'));f.admitted.add('c.txt');f.seed('c','c.txt');
  assert.equal(f.tools.valid(1),false);assert.throws(()=>f.tools.evidence(catalog.receiptId),/stale/);
});

for(const change of ['bytes','admission','missing','withdrawal'])test(change+' invalidates receipts and inherited history across journal/store reopen',async t=>{
  const f=fixture(t);f.seed();const r=await f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'});
  const next=f.make({binding:{workId:'work',revision:2}});next.inherit([1]);assert.equal(next.valid(2),true);
  if(change==='bytes')f.files.set('a.txt',Buffer.from('corrected'));
  if(change==='admission')f.admitted.clear();
  if(change==='missing')f.files.delete('a.txt');
  if(change==='withdrawal')f.tools.base.withdraw('d','a','withdrawn');
  assert.equal(f.tools.valid(1),false);assert.equal(next.valid(2),false);assert.throws(()=>f.tools.evidence(r.receiptId),/stale/);
  const reopened=f.reopen();assert.equal(reopened.valid(1),false);assert.throws(()=>reopened.evidence(r.receiptId),/stale/);
  assert.throws(()=>reopened.assertCurrent(),/context-changed/);assert.ok(f.journal.get('knowledge-change:conversation:work:1:request'));
});

test('admission or bytes changed during read fail closed before returning a receipt',async t=>{
  const f=fixture(t);f.seed();let reads=0;f.setHook(()=>{if(++reads===2)f.admitted.clear();});
  await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'}),/admission-changed/);
  assert.equal(f.journal.entries('knowledge-dependency:input:').length,0);
  f.admitted.add('a.txt');reads=0;f.setHook(()=>{if(++reads===1)f.files.set('a.txt',Buffer.from('changed after initial sync'));});
  await assert.rejects(()=>f.call(f.tools,'input_read',{datasetId:'d',sourceId:'a'}),/retrieval-changed/);
  assert.equal(f.journal.entries('knowledge-dependency:input:').length,0);
});
