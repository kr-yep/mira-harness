import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {KnowledgeBase} from '../src/runtime/knowledge/knowledge-base.ts';
import {KnowledgeTools} from '../src/runtime/knowledge/knowledge-tools.ts';

function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-shared-adapter-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 const files=new Map([['a.txt',Buffer.from('alpha original\n')],['b.txt',Buffer.from('beta private\n')]]);
 function adapter(workId,paths){
  const admitted=new Set(paths),state=new Map();let readHook,active=true;
  const journal={get:key=>state.get(key),fixed:(key,value)=>{if(state.has(key))assert.deepEqual(state.get(key),value);else state.set(key,structuredClone(value));},
   entries:prefix=>[...state].filter(([key])=>key.startsWith(prefix)).map(([,value])=>structuredClone(value))};
  const guard=()=>{if(!active)throw Error('stale-work');};
  const workspace={knowledgeSourceAllowed:path=>{guard();return admitted.has(path);},knowledgeSource:path=>{
   guard();if(!admitted.has(path))throw Error('workspace-path-outside-scope');
   const bytes=files.get(path);if(readHook)readHook(path);
   if(!bytes)throw Error('workspace-file-missing');
   return {bytes,hash:createHash('sha256').update(bytes).digest('hex')};}};
  const tools=new KnowledgeTools({directory:root,storeDirectory:join(root,'shared'),shared:true,projectId:'project',binding:{workId,revision:1},journal,workspace,guard,bindingGuard:guard});
  return {tools,admitted,setHook:hook=>{readHook=hook;},retire:()=>{active=false;},async call(name,args={}){
   const result=await tools.extension().tools.find(tool=>tool.name===name).execute(args);return JSON.parse(result.output[0].text);
  }};
 }
 return {root,files,adapter};
}
const reg=(a,datasetId='d',sourceId='a',path='a.txt',extra={})=>a.call('knowledge_register',{datasetId,sourceId,path,...extra});
const search=a=>a.call('knowledge_search',{datasetId:'d',query:'alpha'});

test('shared sources are reusable across works while metadata, catalog and retrieval stay admitted',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt','b.txt']),b=f.adapter('b',['a.txt']),denied=f.adapter('denied',[]);
 const own=await reg(a);await reg(a,'hidden','b','b.txt');const before=a.tools.base.snapshot('d');
 const r=await search(b);assert.equal(r.hits[0].text,'alpha original\n');assert.notEqual(r.receiptId,own.receiptId);
 assert.throws(()=>b.tools.evidence(own.receiptId),/invalid-knowledge-evidence/);
 assert.deepEqual((await b.call('knowledge_catalog')).datasets,[{datasetId:'d',sourceCount:1}]);
 assert.deepEqual((await denied.call('knowledge_catalog')).datasets,[]);
 assert.deepEqual((await denied.call('knowledge_list',{datasetId:'d'})).sources,[]);
 assert.equal((await search(denied)).noAnswer,true);assert.equal(a.tools.base.snapshot('d'),before);
 await assert.rejects(()=>denied.call('knowledge_withdraw',{datasetId:'d',sourceId:'a',reason:'deny',expectedRevision:1}),/outside-admission/);
 assert.deepEqual((await b.call('knowledge_rebuild',{datasetId:'hidden'})).sources,[]);
});

test('shared path identity and expected revisions prevent stale correction or withdrawal',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt','b.txt']),b=f.adapter('b',['a.txt']);await reg(a);const old=await search(a);
 await assert.rejects(()=>reg(b),/expected-revision-required/);
 await assert.rejects(()=>reg(a,'d','a','b.txt',{expectedRevision:1}),/path-conflict/);
 f.files.set('a.txt',Buffer.from('alpha corrected\n'));await reg(b,'d','a','a.txt',{expectedRevision:1});
 assert.equal(a.tools.valid(1),false);assert.throws(()=>a.tools.evidence(old.receiptId),/stale/);
 await assert.rejects(()=>reg(a,'d','a','a.txt',{expectedRevision:1}),/revision-conflict/);
 await assert.rejects(()=>a.call('knowledge_withdraw',{datasetId:'d',sourceId:'a',reason:'old',expectedRevision:1}),/revision-conflict/);
 assert.equal(a.tools.base.list('d')[0].version,2);assert.equal((await search(b)).hits[0].text,'alpha corrected\n');
});

test('shared withdrawal persists across works and registration, and remains dataset-local',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt']),b=f.adapter('b',['a.txt']);await reg(a);await reg(a,'other');const r=await search(a);
 await b.call('knowledge_withdraw',{datasetId:'d',sourceId:'a',reason:'withdraw',expectedRevision:1});
 assert.equal(a.tools.valid(1),false);assert.throws(()=>a.tools.evidence(r.receiptId),/stale/);
 await reg(b,'d','a','a.txt',{expectedRevision:2});assert.equal((await search(b)).noAnswer,true);
 assert.equal((await b.call('knowledge_search',{datasetId:'other',query:'alpha'})).noAnswer,false);
 assert.equal(a.tools.base.list('d')[0].history.length,2);
});

test('revocation invalidates carried dependencies without poisoning shared status or history',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt']),b=f.adapter('b',['a.txt']);await reg(a);await search(b);const before=a.tools.base.snapshot('d');
 b.admitted.clear();assert.equal(b.tools.valid(1),false);assert.equal(a.tools.base.snapshot('d'),before);assert.equal(a.tools.valid(1),true);
 assert.equal((await search(b)).noAnswer,true);assert.equal(a.tools.base.list('d')[0].status,'included');
});

for(const message of ['workspace-path-outside-policy','workspace-private-runtime-path','Unsafe file link','workspace-source-changed'])
 test('shared read failure '+message+' does not mark missing',async t=>{
  const f=fixture(t),a=f.adapter('a',['a.txt']);await reg(a);const before=a.tools.base.snapshot('d');
  a.setHook(()=>{throw Error(message);});await assert.rejects(()=>search(a),new RegExp(message));assert.equal(a.tools.base.snapshot('d'),before);
 });

test('only actual admitted missing is persisted, with CAS fencing a concurrent correction',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt']);await reg(a);f.files.delete('a.txt');
 a.setHook(()=>{a.setHook(undefined);a.tools.base.register({datasetId:'d',sourceId:'a',path:'a.txt',bytes:Buffer.from('alpha newer\n'),expectedRevision:1,immutablePath:true});});
 await assert.rejects(()=>search(a),/revision-conflict/);assert.equal(a.tools.base.list('d')[0].status,'included');
 const absent=await search(a);assert.equal(absent.noAnswer,true);const missing=a.tools.base.list('d')[0];assert.equal(missing.status,'missing');assert.equal(missing.revision,3);
 f.files.set('a.txt',Buffer.from('alpha restored\n'));assert.equal((await search(a)).noAnswer,false);assert.equal(a.tools.base.list('d')[0].version,3);
});

test('CAS fences a stale sync read and an initial registration race',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt']);await reg(a);
 a.setHook(()=>{a.setHook(undefined);a.tools.base.register({datasetId:'d',sourceId:'a',path:'a.txt',bytes:Buffer.from('alpha concurrent\n'),expectedRevision:1,immutablePath:true});});
 await assert.rejects(()=>search(a),/revision-conflict/);assert.equal(a.tools.base.list('d')[0].version,2);
 a.setHook(()=>{a.setHook(undefined);a.tools.base.register({datasetId:'new',sourceId:'a',path:'a.txt',bytes:Buffer.from('alpha first writer\n'),expectedRevision:0,immutablePath:true});});
 await assert.rejects(()=>reg(a,'new'),/revision-conflict/);assert.equal(a.tools.base.list('new')[0].version,1);
});

test('retired shared adapter neither reads nor mutates storage; explicit admission contract is mandatory',async t=>{
 const f=fixture(t),a=f.adapter('a',['a.txt']);await reg(a);const before=a.tools.base.snapshot('d');a.retire();
 assert.equal(a.tools.valid(1),false);await assert.rejects(()=>search(a),/stale-work/);assert.equal(a.tools.base.snapshot('d'),before);
 assert.throws(()=>new KnowledgeTools({directory:f.root,shared:true,projectId:'p',binding:{workId:'bad',revision:1},journal:{},workspace:{knowledgeSource:()=>{}},guard:()=>{},bindingGuard:()=>{}}),/admission-contract/);
 const legacy=new KnowledgeBase(join(f.root,'.knowledge','legacy'),'project');assert.deepEqual(legacy.list('d'),[]);
});
