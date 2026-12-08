import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,existsSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
function fixture(t){
 const directory=mkdtempSync(join(tmpdir(),'mira-input-fence-')),root=join(directory,'files');mkdirSync(root);
 const filename=join(directory,'work.sqlite'),authority=new WorkAuthority(filename);authority.create('work');
 t.after(()=>{authority.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-input-fence-'));rmSync(directory,{recursive:true,force:true});});
 return {directory,root,filename,authority,binding:{workId:'work',revision:1},
  input:{operationId:'withdraw-one',uploadId:'file-one',sha256:'a'.repeat(64)}};
}
test('source fence is durable, idempotent and rejects a reused operation for another source without rewriting requests or effects',t=>{
 const f=fixture(t);f.authority.recordIntent('unknown','fingerprint',f.binding);
 const proof=f.authority.fenceInputWithdrawal(f.binding,f.input);assert.equal(proof.toRevision,2);
 assert.deepEqual(f.authority.fenceInputWithdrawal({workId:'work',revision:2},f.input),proof);
 assert.deepEqual(f.authority.unresolvedRequests('work'),['unknown']);assert.equal(f.authority.request('unknown','fingerprint').response,null);
 assert.throws(()=>f.authority.fenceInputWithdrawal(f.binding,{...f.input,uploadId:'another'}),/withdrawal-conflict/);
 assert.equal(f.authority.get('work').revision,2);
 const second=new WorkAuthority(f.filename);try{assert.deepEqual(second.inputWithdrawal(f.input.operationId),proof);assert.throws(()=>second.assertCurrent(f.binding),/stale-work/);}finally{second.close();}
});
test('a withdrawal fence before a workspace write prevents every old write, and the in-lock source guard closes the pre-lock check gap',t=>{
 const f=fixture(t);let wrote=0;
 assert.throws(()=>f.authority.withWriteFence(f.binding,()=>{throw Error('source-withdrawal-pending');}),/source-withdrawal-pending/);
 f.authority.fenceInputWithdrawal(f.binding,f.input);
 assert.throws(()=>f.authority.withWriteFence(f.binding,()=>{wrote++;writeFileSync(join(f.root,'answer.md'),'source-derived answer');}),/stale-work/);
 assert.equal(wrote,0);assert.equal(existsSync(join(f.root,'answer.md')),false);
});
function childWriter(f,{crash=false}={}){
 const code=`import {writeFileSync} from 'node:fs';import {join} from 'node:path';
 import {WorkAuthority} from ${JSON.stringify(new URL('../src/runtime/main/work-authority.ts',import.meta.url).href)};
 const authority=new WorkAuthority(process.argv[1]),crash=process.argv[2]==='true',root=process.argv[3];
 try{const result=authority.withWriteFence({workId:'work',revision:1},()=>{
   writeFileSync(join(root,'one.md'),'one.md');process.stdout.write('FIRST\\n');
   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,crash?30000:150);writeFileSync(join(root,'two.md'),'two.md');return 'done';});
   console.log(JSON.stringify({state:result}));}finally{authority.close();}`;
 const child=spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,f.filename,String(crash),f.root],{windowsHide:true});
 let stdout='',stderr='';const exit=once(child,'close');const first=new Promise((ok,fail)=>{child.stdout.on('data',data=>{stdout+=data;if(stdout.includes('FIRST\n'))ok();});child.stderr.on('data',data=>stderr+=data);child.once('error',fail);child.once('close',()=>{if(!stdout.includes('FIRST\n'))fail(Error(stderr||stdout||'child stopped before first write'));});});
 return {child,first,exit,get stdout(){return stdout;},get stderr(){return stderr;}};
}
test('an already writing process finishes before withdrawal acknowledgment; afterwards no old write fence can start',async t=>{
 const f=fixture(t);
 const child=childWriter(f);t.after(()=>{if(child.child.exitCode===null)child.child.kill();});await child.first;
 const proof=f.authority.fenceInputWithdrawal(f.binding,f.input);assert.equal(proof.toRevision,2);
 assert.equal(readFileSync(join(f.root,'one.md'),'utf8'),'one.md');assert.equal(readFileSync(join(f.root,'two.md'),'utf8'),'two.md');
 await child.exit;assert.match(child.stdout,/"state":"done"/);
 assert.throws(()=>f.authority.withWriteFence(f.binding,()=>{}),/stale-work/);
});
test('process death during a write keeps the partial bytes; the fence does not resume or undo it and no old write follows',async t=>{
 const f=fixture(t);
 const child=childWriter(f,{crash:true});t.after(()=>{if(child.child.exitCode===null)child.child.kill();});await child.first;child.child.kill();await child.exit;
 assert.equal(readFileSync(join(f.root,'one.md'),'utf8'),'one.md');assert.equal(existsSync(join(f.root,'two.md')),false);
 const proof=f.authority.fenceInputWithdrawal(f.binding,f.input);assert.equal(proof.toRevision,2);
 assert.throws(()=>f.authority.withWriteFence(f.binding,()=>writeFileSync(join(f.root,'two.md'),'two.md')),/stale-work/);assert.equal(existsSync(join(f.root,'two.md')),false);
 assert.equal(readFileSync(join(f.root,'one.md'),'utf8'),'one.md');
});
