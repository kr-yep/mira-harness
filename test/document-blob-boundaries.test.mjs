import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {DocumentBlobStore} from '../src/runtime/documents/document-blob-store.ts';
const tempRoot=fs.realpathSync(os.tmpdir()),policyHash='a'.repeat(64);
const openStores=new Map();
function fixture(t){
 const root=fs.realpathSync(fs.mkdtempSync(path.join(tempRoot,'mira-blob-boundary-')));
 t.after(()=>{for(const [store,directory] of openStores){const relative=path.relative(root,directory);if(!relative||!relative.startsWith('..')&&!path.isAbsolute(relative)){store.close();openStores.delete(store);}}
  const actual=fs.realpathSync(root),relative=path.relative(tempRoot,actual);
  assert.equal(actual,root);assert.equal(path.resolve(root),root);assert.ok(relative&&!relative.startsWith('..')&&!path.isAbsolute(relative));
  assert.ok(path.basename(actual).startsWith('mira-blob-boundary-'));fs.rmSync(actual,{recursive:true,force:true});});return root;
}
const storeAt=(root)=>{const store=new DocumentBlobStore({directory:root,projectId:'boundary',maxBytes:1024});openStores.set(store,path.resolve(root));return store;};
function oneBlob(root){const files=fs.readdirSync(path.join(root,'blobs'));assert.equal(files.length,1);return path.join(root,'blobs',files[0]);}
const put=(store,id='item',bytes=Buffer.from('body'))=>store.put({id,name:'item.pdf',bytes,policyHash});

test('returns exact verified fd buffer instead of reopening after validation',t=>{
 const root=fixture(t),store=storeAt(root),original=Buffer.from('known original'),changed=Buffer.from('changed bytes!');const meta=put(store,'item',original);
 const target=oneBlob(root),readFile=fs.readFileSync;
 fs.readFileSync=function(file,...args){const value=readFile.call(fs,file,...args);if(typeof file==='number')fs.writeFileSync(target,changed);return value;};
 try{assert.deepEqual(store.read({id:'item',hash:meta.hash,policyHash}),original);}finally{fs.readFileSync=readFile;store.close();}
});
test('new puts sync the write fd once; orphan claims verify and sync the same fd',t=>{
 const root=fixture(t),store=storeAt(root),bytes=Buffer.from('known content');
 const orphan=path.join(root,'blobs',createHash('sha256').update('orphan').digest('hex')+'.bin');
 fs.writeFileSync(orphan,bytes);
 const readFile=fs.readFileSync,sync=fs.fsyncSync,reads=[],syncs=[];
 fs.readFileSync=function(file,...args){if(typeof file==='number')reads.push(file);return readFile.call(fs,file,...args);};
 fs.fsyncSync=function(fd){syncs.push(fd);return sync.call(fs,fd);};
 try{
  put(store,'new',bytes);
  assert.equal(reads.length,1);assert.equal(syncs.length,1);reads.length=0;syncs.length=0;
  put(store,'orphan',bytes);
  assert.equal(reads.length,1);assert.deepEqual(syncs,reads);
 }finally{fs.readFileSync=readFile;fs.fsyncSync=sync;store.close();}
});
test('ancestor replacement cannot redirect put outside store',t=>{
 const root=fixture(t),directory=path.join(root,'store'),outside=path.join(root,'outside');fs.mkdirSync(outside);const store=storeAt(directory);
 fs.renameSync(path.join(directory,'blobs'),path.join(directory,'original-blobs'));fs.symlinkSync(outside,path.join(directory,'blobs'),'junction');
 try{assert.throws(()=>put(store));assert.equal(fs.readdirSync(outside).length,0);}finally{store.close();}
});
test('hardlinked metadata cannot be reopened',t=>{
 const root=fixture(t),store=storeAt(root);store.close();fs.linkSync(path.join(root,'metadata.sqlite'),path.join(root,'metadata-alias.sqlite'));
 assert.throws(()=>storeAt(root));
});
test('lower read cap applies before loading existing bytes',t=>{
 const root=fixture(t),store=storeAt(root),meta=put(store,'item',Buffer.alloc(32,7));store.close();
 const capped=new DocumentBlobStore({directory:root,projectId:'boundary',maxBytes:8});try{assert.throws(()=>capped.read({id:'item',hash:meta.hash,policyHash}));}finally{capped.close();}
});
test('C1 filename controls rejected',t=>{const root=fixture(t),store=storeAt(root);try{assert.throws(()=>store.put({id:'item',name:'bad\u0085.pdf',bytes:Buffer.from('body'),policyHash}));}finally{store.close();}});
test('all IDs use disjoint hash filenames: A/a and device hash lookalike',t=>{
 const root=fixture(t),store=storeAt(root),ids=['A','a','CON','device_'+createHash('sha256').update('CON').digest('hex')];
 try{for(const [i,id] of ids.entries()){const bytes=Buffer.from([i,255]),meta=put(store,id,bytes);assert.deepEqual(store.read({id,hash:meta.hash,policyHash}),bytes);}
  const files=fs.readdirSync(path.join(root,'blobs'));assert.equal(new Set(files).size,4);assert.ok(files.every(f=>/^[0-9a-f]{64}\.bin$/.test(f)));
 }finally{store.close();}
});
test('live namespace mutation invalidates every operation',t=>{
 const root=fixture(t),store=storeAt(root),meta=put(store),db=new DatabaseSync(path.join(root,'metadata.sqlite'));
 try{db.prepare("UPDATE store_namespace SET project_id='another-owner'").run();
  for(const action of [()=>store.inspect('item'),()=>put(store),()=>store.read({id:'item',hash:meta.hash,policyHash}),()=>store.withdraw({id:'item',hash:meta.hash,policyHash,evidence:'owner'})])assert.throws(action,/namespace|Project/);
 }finally{db.close();store.close();}
});
test('missing namespace on reopen cannot reassign an existing raw owner; failed constructor releases DB',t=>{
 const root=fixture(t),store=storeAt(root);put(store);store.close();
 const db=new DatabaseSync(path.join(root,'metadata.sqlite'));db.exec('DELETE FROM store_namespace');db.close();
 assert.throws(()=>storeAt(root),/namespace|Project/);
 assert.throws(()=>new DocumentBlobStore({directory:root,projectId:'different',maxBytes:1024}),/namespace|Project/);
 const check=new DatabaseSync(path.join(root,'metadata.sqlite'));try{assert.equal(check.prepare('SELECT count(*) AS n FROM store_namespace').get().n,0);
  assert.equal(check.prepare('SELECT count(*) AS n FROM blob_metadata').get().n,1);
 }finally{check.close();}
});
test('corrupt stored metadata centrally blocks inspect/read/put/withdraw',t=>{
 const variants=[['name','bad/name'],['version',2],['hash','bad'],['byte_length',-1],['byte_length',1.5],['policy_hash','bad'],['status','bad']];
 for(const [column,value] of variants){const root=fixture(t),store=storeAt(root),meta=put(store),db=new DatabaseSync(path.join(root,'metadata.sqlite'));
  try{db.exec('PRAGMA ignore_check_constraints=ON');db.prepare(`UPDATE blob_metadata SET ${column}=? WHERE id='item'`).run(value);
   for(const action of [()=>store.inspect('item'),()=>put(store),()=>store.read({id:'item',hash:meta.hash,policyHash}),()=>store.withdraw({id:'item',hash:meta.hash,policyHash,evidence:'owner'})])assert.throws(action,/Corrupted/);
   assert.equal(db.prepare('SELECT count(*) AS n FROM blob_withdrawals').get().n,0);
  }finally{db.close();store.close();}
 }
});
test('regular blobs directory replacement rejects without writing replacement',t=>{
 const root=fixture(t),store=storeAt(root);fs.renameSync(path.join(root,'blobs'),path.join(root,'saved-blobs'));fs.mkdirSync(path.join(root,'blobs'));
 try{assert.throws(()=>put(store),/identity changed/);assert.equal(fs.readdirSync(path.join(root,'blobs')).length,0);}finally{store.close();}
});
test('regular store root replacement rejects and original bytes remain owned',t=>{
 const root=fixture(t),directory=path.join(root,'store'),saved=path.join(root,'saved'),store=storeAt(directory);put(store);
 let replaced=false;try{fs.renameSync(directory,saved);replaced=true;}catch(error){if(process.platform!=='win32'||error.code!=='EPERM')throw error;}
 const lstat=fs.lstatSync;
 if(replaced){fs.mkdirSync(directory);fs.mkdirSync(path.join(directory,'blobs'));}
 else fs.lstatSync=function(file,...args){const stat=lstat.call(fs,file,...args);if(String(file)===directory)stat.ino+=typeof stat.ino==='bigint'?1n:65536;return stat;};
 try{assert.throws(()=>store.inspect('item'),/identity changed/);if(replaced)assert.equal(fs.readdirSync(directory).length,1);}finally{fs.lstatSync=lstat;store.close();}
});
test('regular metadata DB replacement cannot redirect an existing open owner',t=>{
 const root=fixture(t),store=storeAt(root),meta=put(store),dbFile=path.join(root,'metadata.sqlite');
 // Actually replace when permitted. Windows locks the open DB, so there the
 // identity-boundary injection represents a different ordinary file, not a link.
 let replaced=false;try{fs.renameSync(dbFile,path.join(root,'original.sqlite'));replaced=true;}catch(error){if(process.platform!=='win32'||!['EPERM','EBUSY'].includes(error.code))throw error;}
 const lstat=fs.lstatSync;let changed=false;
 if(replaced){const other=new DatabaseSync(dbFile);other.exec('CREATE TABLE different_owner(id INTEGER)');other.close();changed=true;}
 else fs.lstatSync=function(file,...args){const stat=lstat.call(fs,file,...args);if(String(file)===dbFile){stat.ino+=typeof stat.ino==='bigint'?1n:65536;changed=true;}return stat;};
 try{assert.throws(()=>store.read({id:'item',hash:meta.hash,policyHash}),/DB identity changed/);assert.equal(changed,true);}finally{fs.lstatSync=lstat;store.close();}
});
test('sidecar hardlink is rejected by live guard',t=>{
 const root=fixture(t),store=storeAt(root);put(store);const sidecar=path.join(root,'metadata.sqlite-wal');fs.linkSync(sidecar,path.join(root,'wal-alias'));
 try{assert.throws(()=>store.inspect('item'),/hard links/);}finally{fs.unlinkSync(path.join(root,'wal-alias'));store.close();}
});
test('zero link count on lstat or opened fd is rejected, not treated as single-link',t=>{
 for(const method of ['lstatSync','fstatSync']){
  const root=fixture(t),store=storeAt(root),meta=put(store),target=oneBlob(root),original=fs[method];
  fs[method]=function(file,...args){const stat=original.call(fs,file,...args);
   if(method==='fstatSync'||String(file)===target)stat.nlink=typeof stat.nlink==='bigint'?0n:0;return stat;};
  try{assert.throws(()=>store.read({id:'item',hash:meta.hash,policyHash}),/link/);}finally{fs[method]=original;store.close();}
 }
});
test('withdrawal corruption cannot forge a included source or erase/conflict an old withdrawal',t=>{
 const root=fixture(t),store=storeAt(root),meta=put(store);store.withdraw({id:'item',hash:meta.hash,policyHash,evidence:'owner'});
 const db=new DatabaseSync(path.join(root,'metadata.sqlite'));
 try{db.prepare("UPDATE blob_metadata SET status='included' WHERE id='item'").run();assert.throws(()=>store.inspect('item'),/Corrupted/);
  db.prepare("UPDATE blob_metadata SET status='withdrawn' WHERE id='item'").run();db.prepare("UPDATE blob_withdrawals SET hash='bad' WHERE id='item'").run();
  assert.throws(()=>store.withdraw({id:'item',hash:meta.hash,policyHash,evidence:'owner'}),/Corrupted/);
  assert.deepEqual(fs.readFileSync(oneBlob(root)),Buffer.from('body'));
 }finally{db.close();store.close();}
});

const moduleURL=new URL('../src/runtime/documents/document-blob-store.ts',import.meta.url).href;
function child(root,code){return spawn(process.execPath,['--experimental-strip-types','--input-type=module','-e',
 `import fs from 'node:fs';import {DocumentBlobStore} from ${JSON.stringify(moduleURL)};const root=${JSON.stringify(root)};const policyHash=${JSON.stringify(policyHash)};${code}`],
 {stdio:['ignore','pipe','pipe','ipc'],windowsHide:true});}
async function exited(process){const [code,signal]=await once(process,'exit');return {code,signal};}
test('real independent process crashes after fsync before metadata commit; exact orphan recovers once',async t=>{
 const root=fixture(t),init=storeAt(root);init.close();
 const worker=child(root,`const store=new DocumentBlobStore({directory:root,projectId:'boundary',maxBytes:1024});const original=fs.fsyncSync;fs.fsyncSync=function(fd){original(fd);process.exit(77);};store.put({id:'crash',name:'item.pdf',bytes:Buffer.from([0,255,1,2]),policyHash});`);
 let stderr='';worker.stderr.on('data',data=>stderr+=data);const result=await exited(worker);assert.equal(result.code,77,stderr);
 const db=new DatabaseSync(path.join(root,'metadata.sqlite'),{readOnly:true});try{assert.equal(db.prepare('SELECT count(*) AS n FROM blob_metadata').get().n,0);}finally{db.close();}
 const file=oneBlob(root),before=fs.readFileSync(file),store=storeAt(root);
 try{assert.equal(store.inspect('crash'),undefined);assert.throws(()=>put(store,'crash',Buffer.from([4,3,2,1])),/Orphan/);
  assert.deepEqual(fs.readFileSync(file),before);const meta=put(store,'crash',before);assert.deepEqual(store.read({id:'crash',hash:meta.hash,policyHash}),before);
  assert.deepEqual(put(store,'crash',before),meta);assert.equal(fs.readdirSync(path.join(root,'blobs')).length,1);
 }finally{store.close();}
});
test('real competing processes serialize same-ID different-body claims without overwrite',async t=>{
 const root=fixture(t),init=storeAt(root);init.close();
 const workers=[0,1].map(n=>child(root,`const store=new DocumentBlobStore({directory:root,projectId:'boundary',maxBytes:1024});process.send('ready');process.once('message',()=>{try{store.put({id:'race',name:'item.pdf',bytes:Buffer.from([${n},255]),policyHash});store.close();process.exit(0);}catch(e){store.close();process.exit(23);}});`));
 let stderr='';for(const worker of workers)worker.stderr.on('data',data=>stderr+=data);
 await Promise.all(workers.map(worker=>once(worker,'message')));const done=workers.map(exited);workers.forEach(worker=>worker.send('go'));
 const results=await Promise.all(done);assert.deepEqual(results.map(r=>r.code).sort((a,b)=>a-b),[0,23],stderr);
 const store=storeAt(root);try{const meta=store.inspect('race'),bytes=store.read({id:'race',hash:meta.hash,policyHash});assert.ok(bytes[0]===0||bytes[0]===1);assert.equal(bytes[1],255);assert.equal(fs.readdirSync(path.join(root,'blobs')).length,1);}finally{store.close();}
});
