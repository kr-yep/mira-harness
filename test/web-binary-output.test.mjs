import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,createHash} from 'node:crypto';
import {WorkspaceFiles} from '../src/runtime/artifacts/workspace-files.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {runCheck} from '../src/runtime/artifacts/verification-process.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const png=Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082','hex');
const filename='來源頁面.png',imagePath='assets/'+filename,note='# 核對\n\n![來源頁面]('+imagePath+')\n';
const query=file=>'/api/outputs/download?'+new URLSearchParams({publicationId:file.publicationId,fileId:file.fileId});

// ENGINEERING boundary: real MainService HTTP, WorkspaceFiles, fixed Node check and
// the real write path. openWork is a narrow output-only facade, not the SDK Main or autonomous/source-lineage acceptance.
async function fixture(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-web-binary-')),root=join(directory,'project');mkdirSync(root);mkdirSync(join(root,'assets'));
  writeFileSync(join(root,'check.mjs'),`import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createHash} from 'node:crypto';
const bytes=readFileSync(${JSON.stringify(imagePath)});assert.equal(createHash('sha256').update(bytes).digest('hex'),${JSON.stringify(sha(png))});
assert.equal(readFileSync('note.md','utf8'),${JSON.stringify(note)});assert.ok(bytes.includes(0));assert.ok(bytes.some(b=>b>=128));console.log('exact mixed bytes checked');`);
  const scope={root,files:['check.mjs','note.md',imagePath],writablePaths:['note.md',imagePath],execution:'trusted-local',
    checks:[{id:'mixed',description:'exact PNG bytes and note link',executable:process.execPath,args:['check.mjs'],sourceFiles:['check.mjs'],timeoutMs:5000}]};
  const grant={id:'engineering',provider:'faux',model:'faux',maxCalls:1,expiresAt:Date.now()+120000};
  const accessCode=randomBytes(32).toString('base64url'),opened=new Map();let service,web;
  const effects={checkProcesses:0,mainSubmissions:0};
  async function restart(){
    opened.clear();service=new MainService({inboxFile:join(directory,'service.sqlite'),openWork:async workId=>{
      const workDirectory=join(directory,workId);mkdirSync(workDirectory,{recursive:true});
      const authority=new WorkAuthority(join(workDirectory,'work.sqlite'));authority.create(workId);
      const journal=new MainJournal(join(workDirectory,'main.sqlite'),grant),binding={workId,revision:1};
      const workspace=new WorkspaceFiles(authority,journal,binding,scope,workDirectory,async(...args)=>{effects.checkProcesses++;return runCheck(...args);});
      const record={authority,journal,workspace,binding};opened.set(workId,record);
      return {binding,outputFiles:()=>{authority.assertCurrent(binding);return {enabled:true,items:workspace.outputFiles()};},outputRead:(id,fileId)=>{authority.assertCurrent(binding);return workspace.readOutputFile(id,fileId);},
        submit:async()=>{effects.mainSubmissions++;throw Error('engineering-output-only-facade-no-model-route');},
        close:async()=>{journal.close();authority.close();}};
    }});
    web=await serveMainWeb({service,workId:'work',conversationId:'chat',accessCode,port:0,conversations:true});
  }
  await restart();t.after(async()=>{await web.close();await service.close();rmSync(directory,{recursive:true,force:true});});
  return {root,effects,get service(){return service;},get record(){return opened.get('work');},
    async publish(){await service.outputFiles('work');const w=opened.get('work').workspace;
      const done=await w.write([{path:'note.md',bytes:Buffer.from(note,'utf8')},{path:imagePath,bytes:png,binary:true}],'read',{drafter:'main'});
      assert.deepEqual(done.written,['note.md',imagePath],JSON.stringify(done));},
    withdraw(){opened.get('work').authority.fenceInputWithdrawal(opened.get('work').binding,{operationId:'withdraw-source',uploadId:'source',sha256:sha('engineering-guarded-source')});},
    async reopen(){await web.close();await service.close();await restart();},
    async login(){const response=await fetch(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':'application/json'},body:JSON.stringify({code:accessCode})});
      assert.equal(response.status,200);return response.headers.get('set-cookie').split(';')[0];},
    request(path,cookie){return fetch(web.localOrigin+path,{headers:cookie?{Cookie:cookie}:{}});}};
}

test('ENGINEERING: PNG HTTP bytes/headers, session/conversation isolation and reopen never replay effects',async t=>{
  const f=await fixture(t);assert.equal((await f.request('/api/outputs')).status,401);assert.equal((await f.request('/api/outputs/download')).status,401);
  let cookie=await f.login();assert.deepEqual(await(await f.request('/api/outputs',cookie)).json(),{enabled:true,items:[]});await f.publish();
  const metadata=await(await f.request('/api/outputs',cookie)).json(),file=metadata.items.find(x=>x.mimeType==='image/png');
  assert.equal(metadata.items.length,2);assert.equal(file.name,filename);assert.equal(file.sha256,sha(png));assert.equal(file.byteLength,png.length);assert.equal('bytes'in file,false);
  assert.doesNotMatch(JSON.stringify(metadata),/mira-web-binary-|project|check\.mjs/);
  const before={...f.effects},writes=f.record.journal.entries('workspace-write:work:'),mtime=statSync(join(f.root,imagePath)).mtimeMs;
  let response=await f.request(query(file),cookie);assert.equal(response.status,200);const bytes=Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes,png);assert.ok(bytes.includes(0));assert.throws(()=>new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  assert.equal(response.headers.get('content-type'),'image/png');assert.equal(response.headers.get('x-mira-content-sha256'),sha(png));assert.equal(Number(response.headers.get('content-length')),png.length);
  assert.equal(response.headers.get('content-disposition'),`attachment; filename="mira-output.png"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  assert.match(response.headers.get('cache-control'),/no-store/);assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.match(response.headers.get('content-security-policy'),/default-src 'none'/);
  const other=f.service.createConversation('other');assert.equal((await f.request(query(file)+'&conversation='+other.id,cookie)).status,404);
  assert.equal((await f.request(query({...file,fileId:'0'.repeat(64)}),cookie)).status,404);
  assert.equal((await f.request('/api/outputs/download?publicationId=../private&fileId='+file.fileId,cookie)).status,400);
  assert.deepEqual(f.effects,before);assert.equal(before.checkProcesses,1);assert.equal(writes.length,1);assert.equal(before.mainSubmissions,0);
  await f.reopen();cookie=await f.login();response=await f.request(query(file),cookie);assert.equal(response.status,200);assert.deepEqual(Buffer.from(await response.arrayBuffer()),png);
  assert.deepEqual(f.effects,before);assert.equal(statSync(join(f.root,imagePath)).mtimeMs,mtime);assert.deepEqual(f.record.journal.entries('workspace-write:work:'),writes);
  writeFileSync(join(f.root,imagePath),Buffer.from([0,255,128]));response=await f.request(query(file),cookie);assert.equal(response.status,404);assert.deepEqual(await response.json(),{error:'output-file-not-readable'});
  assert.deepEqual(readFileSync(join(f.root,imagePath)),Buffer.from([0,255,128]));assert.deepEqual(f.effects,before);
});

test('ENGINEERING: a withdrawn source fences the old revision so no output is listed or served, without provider or filesystem effects',async t=>{
  const f=await fixture(t),cookie=await f.login();await f.publish();const file=(await(await f.request('/api/outputs',cookie)).json()).items.find(x=>x.mimeType==='image/png');
  const before={...f.effects},mtime=statSync(join(f.root,imagePath)).mtimeMs;f.withdraw();
  const listed=await f.request('/api/outputs',cookie);assert.notEqual(listed.status,200);assert.doesNotMatch(await listed.text(),/來源頁面|items/);
  const response=await f.request(query(file),cookie);assert.notEqual(response.status,200);assert.notEqual(response.headers.get('content-type'),'image/png');
  assert.deepEqual(readFileSync(join(f.root,imagePath)),png);assert.equal(statSync(join(f.root,imagePath)).mtimeMs,mtime);assert.deepEqual(f.effects,before);
});
