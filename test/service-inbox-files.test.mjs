import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

const hash='a'.repeat(64),project={id:'project',profileHash:'b'.repeat(64)};
const draft=(id,extra={})=>({conversationId:'chat',clientUploadId:id,name:'notes.txt',format:'.txt',observedMediaType:'text/plain',sha256:hash,byteLength:4,
  blob:{datasetId:'dataset',sourceId:'source-'+id,version:1,hash},...extra});
const input=(id,files=[],extra={})=>({conversationId:'chat',clientRequestId:id,binding:{workId:'work',revision:1},message:'Literal text\nunchanged',
  attachments:files.map(({uploadId,sha256})=>({uploadId,sha256})),...extra});
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'mira-inbox-files-')),path=join(dir,'inbox.sqlite');let store=new ServiceInbox(path);
  store.registerConversation('chat','work',project);store.registerConversation('other','other-work',project);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {path,get store(){return store;},reopen(){store.close();store=new ServiceInbox(path);},sql(fn){const db=new DatabaseSync(path);try{return fn(db);}finally{db.close();}}};
}

test('corrupt pinned manifests or upload edges fail closed after restart without echoing content',t=>{
  const f=fixture(t),file=f.store.registerFileDraft(draft('corruption')),item=f.store.submit(input('one',[file]));
  f.sql(db=>{const row=db.prepare('SELECT manifest FROM inbox_attachment_manifests WHERE requestId=?').get(item.id),manifest=JSON.parse(row.manifest);
    manifest.items[0].name='PRIVATE CORRUPTION';db.prepare('UPDATE inbox_attachment_manifests SET manifest=? WHERE requestId=?').run(JSON.stringify(manifest),item.id);});
  f.reopen();assert.throws(()=>f.store.get(item.id),/^Error: corrupt-inbox-attachment-manifest$/);
  f.sql(db=>{const manifest=item.attachmentManifest;db.prepare('UPDATE inbox_attachment_manifests SET manifest=? WHERE requestId=?').run(JSON.stringify(manifest),item.id);
    db.prepare('DELETE FROM inbox_request_uploads WHERE requestId=?').run(item.id);});
  assert.throws(()=>f.store.get(item.id),/corrupt-inbox-attachment-manifest/);
  f.sql(db=>{db.prepare('INSERT INTO inbox_request_uploads VALUES (?,?,?)').run(item.id,0,file.uploadId);
    db.prepare('DELETE FROM inbox_attachment_manifests WHERE requestId=?').run(item.id);});
  f.reopen();assert.throws(()=>f.store.get(item.id),/corrupt-inbox-attachment-manifest/);
});

test('omitted/empty attachments preserve legacy request, row and event schema',t=>{
  const f=fixture(t),{attachments,...bare}=input('plain');const item=f.store.submit(bare);
  assert.deepEqual(f.store.submit(input('plain')),item);
  assert.deepEqual(Object.keys(item),['id','sequence','conversationId','clientRequestId','binding','message','state']);
  assert.deepEqual(f.store.events('chat')[0].data,item);assert.equal(f.store.requestAttachments(item.id),undefined);
  assert.deepEqual(f.store.attachmentAvailability(item.id),[]);
  assert.deepEqual(f.sql(db=>db.prepare('PRAGMA table_info(inbox_requests)').all().map(r=>r.name)),
    ['sequence','id','conversationId','clientRequestId','workId','revision','message','state','outcome','executorId','token','route','routedFrom']);
});

test('strict descriptors reject extra keys, bad strings, unsafe integers, hashes and prototypes without private errors',t=>{
  const f=fixture(t),privateValue='private-secret-path';
  const changes=[{extra:privateValue},{name:'C:\\'+privateValue},{name:'../secret'},{name:'a\n.txt'},{name:'.'},{name:'x'.repeat(241)},{name:''},{name:'   '},{name:'bad\x85name'},
    {format:''},{format:'TXT'},{format:'.'+'a'.repeat(13)},{format:'txt'},{format:'.TXT'},{format:'.a_b'},{observedMediaType:12},{observedMediaType:'a\n'},{observedMediaType:'a'.repeat(161)},{observedMediaType:'a\x9f'},
    {byteLength:-1},{byteLength:1.2},{byteLength:Number.MAX_SAFE_INTEGER+1},{sha256:hash.toUpperCase()},{sha256:'bad'},
    {blob:{datasetId:'dataset',sourceId:'source',version:0,hash}},{blob:{datasetId:'dataset',sourceId:'source',version:1.2,hash}},
    {blob:{datasetId:'dataset',sourceId:'source',version:Number.MAX_SAFE_INTEGER+1,hash}},
    {blob:{datasetId:'__proto__',sourceId:'source',version:1,hash}}, {blob:{datasetId:'dataset',sourceId:'source..v1',version:1,hash}},
    {blob:{datasetId:'dataset',sourceId:'source',version:1,hash:'c'.repeat(64)}},
    {blob:{datasetId:'dataset',sourceId:'source',version:1,hash,path:privateValue}}];
  const malformed=[null,[],Object.assign(Object.create({}),draft('proto')), ...changes.map(c=>draft('bad',c)),
    Object.defineProperty(draft('getter'),'name',{get(){throw Error(privateValue);},enumerable:true}),
    Object.assign(draft('symbol'),{[Symbol('private')]:privateValue})];
  for(const value of malformed)assert.throws(()=>f.store.registerFileDraft(value),error=>error.message==='invalid-file-draft');
  assert.deepEqual(f.store.listFileDrafts('chat'),[]);
  const empty=f.store.registerFileDraft(draft('empty',{byteLength:0,observedMediaType:null}));assert.equal(empty.byteLength,0);
  // Opaque display text and browser observations are preserved byte-for-byte as JS strings.
  const display='  複本<測試>:"|?*.TXT  ',observation=' Text/Plain; BrowserCase=YES ';
  const aligned=f.store.registerFileDraft(draft('aligned',{name:display,format:'.md',observedMediaType:observation,
    blob:{datasetId:'input-files.v1',sourceId:'source.v2_3-4',version:1,hash}}));
  assert.equal(aligned.name,display);assert.equal(aligned.format,'.md');assert.equal(aligned.observedMediaType,observation);
  assert.equal(aligned.blob.datasetId,'input-files.v1');assert.equal(aligned.blob.sourceId,'source.v2_3-4');
  for(const [id,format] of [['extension-ts','.ts'],['extension-max','.'+'a'.repeat(12)]])
    assert.equal(f.store.registerFileDraft(draft(id,{format})).format,format);
  assert.equal(f.store.registerFileDraft(draft('media-empty',{observedMediaType:''})).observedMediaType,'');
  assert.equal(f.store.registerFileDraft(draft('media-max',{observedMediaType:'x'.repeat(160)})).observedMediaType.length,160);
  assert.equal(f.store.registerFileDraft(draft('name-max',{name:'界'.repeat(240)})).name.length,240);
  for(const blob of [{datasetId:'a'.repeat(81),sourceId:'valid',version:1,hash},
    {datasetId:'.leading',sourceId:'valid',version:1,hash},{datasetId:'valid',sourceId:'..',version:1,hash},
    {datasetId:'valid',sourceId:'has/slash',version:1,hash}])
    assert.throws(()=>f.store.registerFileDraft(draft('bad-reference',{blob})),error=>error.message==='invalid-file-draft');
  // Prototype-like opaque values are valid Knowledge IDs and are never used as map keys.
  assert.equal(f.store.registerFileDraft(draft('opaque',{blob:{datasetId:'constructor',sourceId:'prototype',version:1,hash}})).blob.datasetId,'constructor');
  f.reopen();assert.deepEqual(f.store.fileDraft('chat',aligned.uploadId),aligned);

});

test('upload retry canonicalizes key order and conflicts on identity changes; same names stay distinct',t=>{
  const f=fixture(t),first=f.store.registerFileDraft(draft('one'));
  assert.deepEqual(f.store.registerFileDraft({...draft('one'),blob:{hash,version:1,sourceId:'source-one',datasetId:'dataset'}}),first);
  for(const change of [{name:'other.txt'},{byteLength:5},{format:'.md'},{observedMediaType:null},
    {blob:{datasetId:'other',sourceId:'source-one',version:1,hash}}, {blob:{datasetId:'dataset',sourceId:'source-one',version:2,hash}},
    {sha256:'c'.repeat(64),blob:{datasetId:'dataset',sourceId:'source-one',version:1,hash:'c'.repeat(64)}}])
    assert.throws(()=>f.store.registerFileDraft(draft('one',change)),/file-draft-conflict/);
  const second=f.store.registerFileDraft(draft('two'));assert.notEqual(second.uploadId,first.uploadId);
  assert.equal(second.name,first.name);assert.equal(first.status,'draft');assert.equal(first.revision,1);
  f.reopen();assert.deepEqual(f.store.fileDraft('chat',first.uploadId),first);
});

test('lookup and admission require the registered conversation and captured work/project scope',t=>{
  const f=fixture(t),file=f.store.registerFileDraft(draft('one'));
  assert.throws(()=>f.store.registerFileDraft(draft('unknown',{conversationId:'missing'})),/conversation-not-found/);
  assert.throws(()=>f.store.fileDraft('other',file.uploadId),/file-draft-not-found/);
  assert.throws(()=>f.store.submit(input('wrong-chat',[file],{conversationId:'other',binding:{workId:'other-work',revision:1}})),/file-draft-not-found/);
  assert.throws(()=>f.store.submit(input('wrong-work',[file],{binding:{workId:'wrong',revision:1}})),/conversation-binding-conflict/);
  f.sql(db=>db.prepare('UPDATE conversation_projects SET profileHash=? WHERE conversationId=?').run('c'.repeat(64),'chat'));
  assert.throws(()=>f.store.fileDraft('chat',file.uploadId),/file-scope-conflict/);
  assert.throws(()=>f.store.submit(input('changed-project',[file])),/file-scope-conflict/);
});

test('submit freezes complete ordered metadata, keeps message literal and rejects changed replay',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),b=f.store.registerFileDraft(draft('b'));
  const item=f.store.submit(input('one',[a,b])),manifest=item.attachmentManifest;
  assert.equal(item.message,input('one').message);assert.equal(manifest.items.length,2);
  assert.equal(manifest.hash,createHash('sha256').update(JSON.stringify(manifest.items)).digest('hex'));
  assert.ok(!('status' in manifest.items[0]));assert.ok(!('revision' in manifest.items[0]));
  assert.deepEqual(manifest.items[0].blob,a.blob);assert.deepEqual(manifest.items[0].project,project);
  assert.deepEqual(f.store.submit(input('one',[a,b])),item);
  for(const changed of [input('one',[b,a]),input('one',[a]),input('one',[]),input('one',[a,b],{message:'changed'}),
    input('one',[a,b],{binding:{workId:'work',revision:2}}),input('one',[a,b],{attachments:[{uploadId:a.uploadId,sha256:'c'.repeat(64)},{uploadId:b.uploadId,sha256:b.sha256}]})])
    assert.throws(()=>f.store.submit(changed),/inbox-request-conflict/);
  assert.equal(f.store.fileDraft('chat',a.uploadId).status,'accepted');assert.equal(f.store.fileDraft('chat',a.uploadId).revision,2);
  assert.equal(f.sql(db=>db.prepare('SELECT COUNT(*) AS n FROM inbox_request_uploads').get().n),2);
});

test('accepted versions can be reused in same conversation, never silently replaced',t=>{
  const f=fixture(t),file=f.store.registerFileDraft(draft('one'));
  const a=f.store.submit(input('a',[file])),b=f.store.submit(input('b',[file]));
  assert.deepEqual(a.attachmentManifest,b.attachmentManifest);assert.equal(f.store.fileDraft('chat',file.uploadId).revision,2);
  assert.deepEqual(f.store.registerFileDraft(draft('one')),f.store.fileDraft('chat',file.uploadId));
  assert.deepEqual(f.store.attachmentAvailability(a.id),[{uploadId:file.uploadId,status:'accepted',revision:2,available:true}]);
  assert.throws(()=>f.store.discardFileDraft('chat',file.uploadId,2),/file-not-draft/);
});

test('discard is CAS, idempotent and preserves history; discard-first submit loses without partial acceptance',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),b=f.store.registerFileDraft(draft('b'));
  assert.throws(()=>f.store.discardFileDraft('chat',b.uploadId,2),/file-revision-conflict/);
  assert.throws(()=>f.store.discardFileDraft('chat',b.uploadId,0),/invalid-file-revision/);
  const discarded=f.store.discardFileDraft('chat',b.uploadId,1);assert.equal(discarded.status,'discarded');assert.equal(discarded.revision,2);
  assert.deepEqual(f.store.discardFileDraft('chat',b.uploadId,1),discarded);assert.deepEqual(f.store.discardFileDraft('chat',b.uploadId,2),discarded);
  assert.throws(()=>f.store.discardFileDraft('chat',b.uploadId,3),/file-revision-conflict/);
  assert.throws(()=>f.store.submit(input('failed',[a,b])),/file-unavailable/);
  assert.equal(f.store.fileDraft('chat',a.uploadId).status,'draft');assert.equal(f.store.find('chat','failed'),undefined);
  assert.deepEqual(f.store.events('chat'),[]);assert.equal(f.store.listFileDrafts('chat').length,2);
});

test('missing file, hash mismatch and invalid selections fail atomically',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a'));
  const bad=[null,{},new Array(1),[{uploadId:a.uploadId,sha256:hash,extra:'secret'}],
    [{uploadId:'__proto__',sha256:hash}], [{uploadId:a.uploadId,sha256:hash.toUpperCase()}],
    [{uploadId:a.uploadId,sha256:hash},{uploadId:a.uploadId,sha256:hash}],Array.from({length:17},(_,i)=>({uploadId:'id-'+i,sha256:hash}))];
  for(const attachments of bad)assert.throws(()=>f.store.submit(input('bad',[],{attachments})),/invalid-inbox-attachments/);
  assert.throws(()=>f.store.submit(input('missing',[a,{uploadId:'missing',sha256:hash}])),/file-draft-not-found/);
  assert.throws(()=>f.store.submit(input('wrong-hash',[],{attachments:[{uploadId:a.uploadId,sha256:'c'.repeat(64)}]})),/file-unavailable/);
  assert.equal(f.store.fileDraft('chat',a.uploadId).status,'draft');assert.deepEqual(f.store.events('chat'),[]);
  assert.equal(f.sql(db=>db.prepare('SELECT COUNT(*) AS n FROM inbox_request_uploads').get().n),0);
});

test('storage failure after draft transition rolls back request, manifest, edges, events and lifecycle',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),b=f.store.registerFileDraft(draft('b'));
  f.sql(db=>db.exec("CREATE TRIGGER fail_submission BEFORE INSERT ON inbox_events BEGIN SELECT RAISE(ABORT,'private-secret-content'); END"));
  assert.throws(()=>f.store.submit(input('one',[a,b])),error=>error.message==='inbox-storage-failure');
  for(const file of [a,b])assert.deepEqual(f.store.fileDraft('chat',file.uploadId),file);
  assert.equal(f.store.find('chat','one'),undefined);assert.deepEqual(f.store.events('chat'),[]);
  for(const table of ['inbox_requests','inbox_attachment_manifests','inbox_request_uploads'])
    assert.equal(f.sql(db=>db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n),0);
  f.sql(db=>db.exec('DROP TRIGGER fail_submission'));assert.equal(f.store.submit(input('one',[a,b])).attachmentManifest.items.length,2);
});

test('restart and lifecycle events preserve exact snapshots; caller mutation cannot alter durable state',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),item=f.store.submit(input('one',[a])),snapshot=structuredClone(item.attachmentManifest);
  item.attachmentManifest.items[0].name='caller edit';assert.deepEqual(f.store.requestAttachments(item.id),snapshot);
  const claim=f.store.claimNext('owner');f.store.pauseWork('work');f.store.pauseWork('work',false);
  f.store.executorStopped('owner');f.store.requeueContinuation(item.id);const next=f.store.claimNext('next');
  f.store.settle(next,{state:'answered',message:'done',evidence:[]});f.reopen();
  for(const event of f.store.events('chat')){assert.equal(event.data.message,item.message);assert.deepEqual(event.data.attachmentManifest,snapshot);}
  assert.deepEqual(f.store.get(item.id).attachmentManifest,snapshot);assert.deepEqual(f.store.list('work')[0].attachmentManifest,snapshot);
});

test('recovery and reconciliation keep attachment manifests',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),one=f.store.submit(input('one',[a]));
  f.store.claimNext('owner');f.store.executorStopped('owner');
  const done=f.store.recoverCompleted(one.id,one.message,{state:'answered',message:'receipt',evidence:[]});
  assert.deepEqual(done.attachmentManifest,one.attachmentManifest);
  const two=f.store.submit(input('two',[a]));f.store.claimNext('other-owner');f.store.executorStopped('other-owner');
  const interrupted=f.store.reconcileInterrupted(two.id,{executionStopped:true,evidence:'host receipt'});
  assert.deepEqual(interrupted.attachmentManifest,two.attachmentManifest);
});

test('project routing fails closed until explicit attachment transfer integration',t=>{
  const f=fixture(t),a=f.store.registerFileDraft(draft('a')),item=f.store.submit(input('one',[a])),claim=f.store.claimNext('owner');
  assert.throws(()=>f.store.settleProjectRoute(claim,{id:'destination',profileHash:'d'.repeat(64)}),/attachment-project-route-unsupported/);
  assert.equal(f.store.get(item.id).state,'running');assert.equal(f.store.conversations().items.length,2);
});

function concurrentFileAction(path,mode,file){
  const moduleUrl=new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href;
  const code=`import {ServiceInbox} from ${JSON.stringify(moduleUrl)};
    const store=new ServiceInbox(process.argv[1]),mode=process.argv[2],file=JSON.parse(process.argv[3]);
    try{const result=mode==='discard'?store.discardFileDraft('chat',file.uploadId,1):
      store.submit({conversationId:'chat',clientRequestId:'race',binding:{workId:'work',revision:1},message:'race',attachments:[{uploadId:file.uploadId,sha256:file.sha256}]});
      console.log(JSON.stringify({ok:true,state:result.status??result.state}));
    }catch(error){console.log(JSON.stringify({ok:false,error:error.message}));}finally{store.close();}`;
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,path,mode,JSON.stringify(file)],{windowsHide:true});
    let stdout='',stderr='';child.stdout.on('data',chunk=>stdout+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(stdout)):reject(Error(stderr)));
  });
}
test('cross-process discard versus submit has exactly one durable winner',async t=>{
  const f=fixture(t),file=f.store.registerFileDraft(draft('race'));
  const [discard,submit]=await Promise.all([concurrentFileAction(f.path,'discard',file),concurrentFileAction(f.path,'submit',file)]);
  assert.equal(Number(discard.ok)+Number(submit.ok),1);f.reopen();
  const current=f.store.fileDraft('chat',file.uploadId),request=f.store.find('chat','race');
  if(discard.ok){assert.equal(current.status,'discarded');assert.equal(submit.error,'file-unavailable');assert.equal(request,undefined);assert.deepEqual(f.store.events('chat'),[]);}
  else{assert.equal(current.status,'accepted');assert.equal(discard.error,'file-revision-conflict');assert.equal(request.attachmentManifest.items[0].uploadId,file.uploadId);assert.equal(f.store.events('chat').length,1);}
  assert.equal(current.revision,2);
});
