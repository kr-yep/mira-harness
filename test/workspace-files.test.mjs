import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,readdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {runCheck} from '../src/runtime/artifacts/verification-process.ts';
import {retireOldCandidates} from '../src/runtime/main/main-recovery.ts';
import {DatabaseSync} from 'node:sqlite';

const pass={state:'passed',exitCode:0,stdout:'pass',stderr:'',wallMs:1};
function setup(t,{execute=async()=>pass,policy=true,extensions=['.md','.txt']}={}){
  const directory=mkdtempSync(join(tmpdir(),'mira-files-')),root=join(directory,'project'),state=join(directory,'state');
  mkdirSync(join(root,'documents'),{recursive:true});mkdirSync(join(root,'inbox'));mkdirSync(state);
  writeFileSync(join(root,'README.md'),'readme');writeFileSync(join(root,'documents','notes.md'),'old notes\n');
  writeFileSync(join(root,'inbox','mail.txt'),'Meeting moved to Friday.\n');writeFileSync(join(root,'inbox','photo.png'),'png');
  const binding={workId:'work',revision:1},grant={id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:2};
  const authority=new WorkAuthority(join(directory,'work.sqlite'));authority.create('work');
  const journal=new MainJournal(join(directory,'main.sqlite'),grant);
  const runs=[];
  const scope={root,files:['README.md','documents/notes.md'],writablePaths:['documents/notes.md'],execution:'trusted-local',
    checks:[{id:'format',description:'document format',executable:process.execPath,args:['check.mjs'],timeoutMs:5000}],
    ...(policy?{filePolicy:{readableRoots:['inbox','documents'],writableRoots:['documents'],allowedExtensions:extensions,excludedPaths:[],maxFiles:128}}:{})};
  const files=new WorkspaceFiles(authority,journal,binding,scope,state,async(profile,dir,signal)=>{
    runs.push({profile:profile.id,files:readdirSync(join(dir,'documents')).sort(),notes:existsSync(join(dir,'documents','notes.md'))?readFileSync(join(dir,'documents','notes.md'),'utf8'):null});
    return execute(profile,dir,signal);});
  t.after(()=>{journal.close();authority.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-files-'));rmSync(directory,{recursive:true,force:true});});
  return {directory,root,state,binding,authority,journal,files,runs,scope};
}
const notes=f=>readFileSync(join(f.root,'documents','notes.md'),'utf8');
const text=s=>Buffer.from(s,'utf8');

test('Edge checks the current file and reports checks run on a proposed write',async t=>{
  const f=setup(t);
  assert.deepEqual(await f.files.checkCurrent(),{passed:['format']});
  assert.equal(f.runs.at(-1).notes,'old notes\n');
  const path='documents/notes.md';
  f.files.readFiles([path]);
  const result=await f.files.write([{path,bytes:text('new notes\n')}],'read',{drafter:'edge',reportChecks:true});
  assert.deepEqual(result.written,[path]);
  assert.deepEqual(result.checksPassed,['format']);
  assert.equal(f.runs.at(-1).notes,'new notes\n');
  assert.equal(notes(f),'new notes\n');
});

test('any file under the readable folders with an allowed extension is readable without admission',t=>{
  const f=setup(t);
  const read=f.files.readFiles(['inbox/mail.txt','documents/notes.md','README.md']);
  assert.deepEqual(read.files.map(x=>x.text),['Meeting moved to Friday.\n','old notes\n','readme']);
  const refused=f.files.readFiles(['inbox/photo.png','../outside.md','state/x.md']).files;
  assert.ok(refused.every(x=>/not-readable/.test(x.error)),JSON.stringify(refused));
  assert.deepEqual(f.files.listFiles().files.map(x=>x.path),['README.md','documents/notes.md','inbox/mail.txt']);
  assert.deepEqual(f.files.listFiles('documents').files,[{path:'documents/notes.md',writable:true}]);
  assert.deepEqual(f.files.searchFiles('friday').matches,[{path:'inbox/mail.txt',line:1,text:'Meeting moved to Friday.\n'.trimEnd()}]);
  assert.equal(f.files.workerSource('inbox/mail.txt').content,'Meeting moved to Friday.\n');
});

test('writes outside the writable folders or with another extension are refused before any check runs',async t=>{
  const f=setup(t);
  await assert.rejects(f.files.write([{path:'inbox/new.md',bytes:text('x')}],'read',{drafter:'main'}),/not-writable: "inbox\/new.md"/);
  await assert.rejects(f.files.write([{path:'documents/new.json',bytes:text('{}')}],'read',{drafter:'main'}),/not-writable/);
  await assert.rejects(f.files.write([{path:'README.md',bytes:text('x')}],'read',{drafter:'main'}),/not-writable/);
  await assert.rejects(f.files.write([{path:'../escape.md',bytes:text('x')}],'read',{drafter:'main'}),/not-writable/);
  assert.equal(f.runs.length,0);
});

test('replacing a file needs a read of it, and a file changed on disk since that read is refused',async t=>{
  const f=setup(t);
  await assert.rejects(f.files.write([{path:'documents/notes.md',bytes:text('new')}],'read',{drafter:'main'}),/not-read: documents\/notes.md/);
  f.files.readFiles(['documents/notes.md']);
  writeFileSync(join(f.root,'documents','notes.md'),'the owner edited this');
  await assert.rejects(f.files.write([{path:'documents/notes.md',bytes:text('new')}],'read',{drafter:'main'}),/changed-on-disk: documents\/notes.md changed since you last read it/);
  assert.equal(notes(f),'the owner edited this');
  f.files.readFiles(['documents/notes.md']);
  assert.deepEqual((await f.files.write([{path:'documents/notes.md',bytes:text('new')}],'read',{drafter:'main'})).written,['documents/notes.md']);
  assert.equal(notes(f),'new');
  // A new file needs no read; it must still not exist when written.
  assert.deepEqual((await f.files.write([{path:'documents/sub/summary.md',bytes:text('sum')}],'read',{drafter:'main'})).written,['documents/sub/summary.md']);
});

test('a change on disk while the checks or the review run is refused at the write',async t=>{
  const f=setup(t);f.files.readFiles(['documents/notes.md']);
  f.files.setReview(async()=>{writeFileSync(join(f.root,'documents','notes.md'),'edited during review');return {ok:true};});
  await assert.rejects(f.files.write([{path:'documents/notes.md',bytes:text('mine')}],'read',{drafter:'main'}),/changed while the checks or review ran; nothing was written/);
  assert.equal(notes(f),'edited during review');
});

test('checks run once on a copy with all files of the call; a failing check writes nothing',async t=>{
  let fail=true;const f=setup(t,{execute:async()=>fail?{state:'failed',exitCode:1,stdout:'',stderr:'bad heading',wallMs:1}:pass});
  f.files.readFiles(['documents/notes.md']);
  const failed=await f.files.write([{path:'documents/notes.md',bytes:text('a')},{path:'documents/b.md',bytes:text('b')}],'read',{drafter:'main'});
  assert.deepEqual(failed.written,[]);assert.equal(failed.check.result,'failed');assert.match(failed.check.output,/bad heading/);
  assert.equal(notes(f),'old notes\n');assert.equal(existsSync(join(f.root,'documents','b.md')),false);
  assert.deepEqual(f.runs,[{profile:'format',files:['b.md','notes.md'],notes:'a'}]);
  fail=false;
  const ok=await f.files.write([{path:'documents/notes.md',bytes:text('a')},{path:'documents/b.md',bytes:text('b')}],'read',{drafter:'main'});
  assert.deepEqual(ok.written,['documents/notes.md','documents/b.md']);assert.equal(f.runs.length,2);
  assert.deepEqual((await f.files.write([{path:'documents/notes.md',bytes:text('a')}],'read',{drafter:'main'})).written,[],'unchanged content is not checked or written again');
  assert.equal(f.runs.length,2);
});

test('several files get one review; changes-requested and unavailable write nothing',async t=>{
  const f=setup(t);f.files.readFiles(['documents/notes.md']);
  const seen=[];let verdict={ok:false,review:{state:'changes-requested',feedback:'1. wrong date'}};
  f.files.setReview(async input=>{seen.push(input.changes.map(c=>[c.path,c.before??null,c.after]));return verdict;});
  const files=[{path:'documents/notes.md',bytes:text('Friday')},{path:'documents/c.md',bytes:text('c')}];
  const rejected=await f.files.write(files,'read',{drafter:'main',note:'summary of the mail',sources:['inbox/mail.txt']});
  assert.deepEqual(rejected,{written:[],notWritten:['documents/notes.md','documents/c.md'],review:{state:'changes-requested',feedback:'1. wrong date'}});
  assert.deepEqual(seen,[[['documents/notes.md','old notes\n','Friday'],['documents/c.md',null,'c']]]);
  verdict={ok:false,review:{state:'unavailable'}};
  assert.equal((await f.files.write(files,'read',{drafter:'main'})).review.state,'unavailable');
  assert.equal(notes(f),'old notes\n');assert.equal(existsSync(join(f.root,'documents','c.md')),false);
  verdict={ok:true,review:{state:'approved',reviewer:{route:'claude-review'}}};
  const ok=await f.files.write(files,'read',{drafter:'main'});
  assert.deepEqual(ok.review,{state:'approved',reviewer:{route:'claude-review'}});assert.equal(notes(f),'Friday');
});

test('a replaced file stays recoverable in the hidden state folder; no write deletes a file',async t=>{
  const f=setup(t);f.files.readFiles(['documents/notes.md']);
  await f.files.write([{path:'documents/notes.md',bytes:text('v2')}],'read',{drafter:'main'});
  const record=f.journal.entries('workspace-write:work:')[0];
  assert.equal(record.files[0].created,false);
  assert.ok(record.files[0].backup.startsWith(join(f.state,'.file-history')));
  assert.equal(readFileSync(record.files[0].backup,'utf8'),'old notes\n');
  assert.equal(f.files.readable(record.files[0].backup.slice(f.root.length+1).split(sep).join('/')),false);
  // The agent-base form: a file absent from the agent's copy is simply not part of the write.
  await assert.rejects(f.files.write([{path:'documents/notes.md',bytes:text('agent')}],{'documents/notes.md':'0'.repeat(64)},{drafter:'claude'}),/changed in the workspace after the agent started/);
  assert.equal(notes(f),'v2');assert.ok(existsSync(join(f.root,'README.md')));
});

test('edit_files needs each find text exactly once in the current file',async t=>{
  const f=setup(t);
  writeFileSync(join(f.root,'documents','notes.md'),'a b a');f.files.readFiles(['documents/notes.md']);
  assert.throws(()=>f.files.planEdits([{path:'documents/notes.md',find:'a',replace:'x'}]),/edit-find-not-unique/);
  assert.throws(()=>f.files.planEdits([{path:'documents/notes.md',find:'zzz',replace:'x'}]),/edit-find-not-found/);
  assert.throws(()=>f.files.planEdits([{path:'documents/missing.md',find:'a',replace:'x'}]),/edit-file-missing/);
  const planned=f.files.planEdits([{path:'documents/notes.md',find:'a b',replace:'A B'}]);
  await f.files.write(planned,'read',{drafter:'main'});assert.equal(notes(f),'A B a');
});

test('host document images only create new files and reach the reviewer as unseen',async t=>{
  const f=setup(t,{extensions:['.md','.txt','.png']});
  const png=Buffer.from([137,80,78,71,0,1,2,255]);
  const seen=[];f.files.setReview(async input=>{seen.push(input.changes);return {ok:true};});
  assert.deepEqual((await f.files.write([{path:'documents/page-1.png',bytes:png,binary:true}],'read',{drafter:'main'})).written,['documents/page-1.png']);
  assert.equal(seen[0][0].omitted,'binary');assert.equal(seen[0][0].after,undefined);
  await assert.rejects(f.files.write([{path:'documents/page-1.png',bytes:Buffer.from([1]),binary:true}],'read',{drafter:'main'}),/file-exists/);
  assert.deepEqual(readFileSync(join(f.root,'documents','page-1.png')),png);
});

test('downloads list new writes and old applied publications read-only, checking current bytes',async t=>{
  const f=setup(t);f.files.readFiles(['documents/notes.md']);
  await f.files.write([{path:'documents/notes.md',bytes:text('v2')}],'read',{drafter:'main'});
  const old=[{id:'artifact-'+'a'.repeat(64),root:f.files.scope.root,binding:f.binding,state:'applied',changes:[{path:'documents/old.md',content:'old'}]}];
  writeFileSync(join(f.root,'documents','old.md'),'old');
  const items=f.files.outputFiles(old);
  assert.deepEqual(items.map(i=>i.path),['documents/notes.md','documents/old.md']);
  assert.equal(f.files.readOutputFile(items[1].publicationId,items[1].fileId,old).bytes.toString(),'old');
  writeFileSync(join(f.root,'documents','old.md'),'changed');
  assert.throws(()=>f.files.readOutputFile(items[1].publicationId,items[1].fileId,old),/output-file-changed/);
});

test('an old conversation with unfinished staged candidates opens: they are retired and files stay as they are',t=>{
  const f=setup(t);
  // Old rows are inserted the way the retired tools stored them.
  const db=new DatabaseSync(join(f.directory,'work.sqlite'));
  try{db.prepare('INSERT INTO mira_publications (id,workId,revision,plan,state,evidence) VALUES (?,?,?,?,?,?)')
    .run('artifact-old','work',1,JSON.stringify({id:'artifact-old',binding:f.binding,root:f.root,changes:[{path:'documents/notes.md',beforeHash:null,content:'never written'}]}),'staged',null);}
  finally{db.close();}
  assert.deepEqual(retireOldCandidates(f.authority,f.binding),['artifact-old']);
  assert.equal(f.authority.publication('artifact-old').state,'discarded');
  assert.deepEqual(f.authority.pendingPublications(),[]);
  assert.equal(notes(f),'old notes\n');
});

test('runner uses fixed argv, drops inherited credentials, and treats timeout/output overflow as unknown',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-check-'));t.after(()=>{assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-check-'));rmSync(dir,{recursive:true,force:true});});
  const profile=args=>({id:'test',description:'test',executable:process.execPath,args,timeoutMs:2000});
  process.env.MIRA_TEST_SECRET='secret';try{const r=await runCheck(profile(['-e','if(process.env.MIRA_TEST_SECRET)process.exit(1);console.log("ok")']),dir);assert.equal(r.state,'passed');}finally{delete process.env.MIRA_TEST_SECRET;}
  const r=await runCheck({...profile(['-e','setInterval(()=>{},1000)']),timeoutMs:100},dir);assert.equal(r.state,'unconfirmed');assert.equal(r.reason,'timeout');
  const large=await runCheck(profile(['-e','console.log("x".repeat(300000))']),dir);assert.equal(large.state,'unconfirmed');assert.equal(large.reason,'output-limit');
});

test('check deadline adapts to this profile history with the declared timeout as floor (limits audit item 3)',async t=>{
  const {adaptiveCheckDeadline,CHECK_TIMEOUT_CEILING_MS}=await import('../src/runtime/artifacts/verification-process.ts');
  const profile={id:'test',description:'d',executable:process.execPath,args:[],timeoutMs:10000};
  const run=(wallMs,extra={})=>({profileId:'test',profileHash:'h',result:{state:'passed',exitCode:0,stdout:'',stderr:'',wallMs,...extra}});
  assert.equal(adaptiveCheckDeadline([],profile,'h'),CHECK_TIMEOUT_CEILING_MS,'cold start uses the ceiling');
  assert.equal(adaptiveCheckDeadline([run(1000),run(1200),run(900)],profile,'h'),10000,'fast checks keep the declared floor');
  assert.equal(adaptiveCheckDeadline([run(6000),run(7000),run(5000)],profile,'h'),28000,'slower checks get 4 x p95');
  assert.equal(adaptiveCheckDeadline([run(6000),run(7000),run(5000)],profile,'other'),CHECK_TIMEOUT_CEILING_MS,'another profile hash is not history');
  assert.equal(adaptiveCheckDeadline([run(60000),run(70000),run(50000)],profile,'h'),CHECK_TIMEOUT_CEILING_MS,'never above the ceiling');
  const timedOut=run(28000,{state:'unconfirmed',reason:'timeout',deadlineMs:28000});
  assert.equal(adaptiveCheckDeadline([run(6000),run(7000),run(5000),timedOut],profile,'h'),56000,'a timeout doubles the next deadline');
  // Wired through write: the run gets the adapted deadline and each run is recorded for the next one.
  const seen=[];const f=setup(t,{execute:async p=>{seen.push(p.timeoutMs);return pass;}});
  f.files.readFiles(['documents/notes.md']);
  await f.files.write([{path:'documents/notes.md',bytes:text('x')}],'read',{drafter:'main'});
  assert.deepEqual(seen,[CHECK_TIMEOUT_CEILING_MS]);
  assert.equal(f.journal.entries('check-run:').length,1);
});
