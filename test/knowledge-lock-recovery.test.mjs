import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {KnowledgeBase} from '../src/runtime/knowledge/knowledge-base.ts';
const moduleUrl=new URL('../src/runtime/knowledge/knowledge-base.ts',import.meta.url).href;
const options=(sourceId='a')=>({datasetId:'d',sourceId,path:sourceId+'.txt',bytes:Buffer.from('original '+sourceId)});
function fixture(t){const directory=fs.mkdtempSync(join(tmpdir(),'mira-lock-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const kb=new KnowledgeBase(directory,'p');kb.register(options());return {directory,kb,root:join(directory,'p')};}
function child(t,f,body){const p=spawn(process.execPath,['--input-type=module','-e',`import * as fs from 'node:fs';import * as path from 'node:path';import {KnowledgeBase} from ${JSON.stringify(moduleUrl)};const directory=${JSON.stringify(f.directory)};const kb=new KnowledgeBase(directory,'p');${body}`],{stdio:['ignore','pipe','pipe']});
 let output='';p.stdout.on('data',b=>output+=b);p.stderr.on('data',b=>output+=b);
 const done=new Promise((resolve,reject)=>{p.once('error',reject);p.once('close',(code,signal)=>resolve({code,signal,output}));});
 t.after(async()=>{if(p.exitCode===null&&p.signalCode===null){p.kill();await done;}});return {p,done};}
const instrumentation=`const atomic=kb.atomic.bind(kb),nativeFsync=kb.fsync.bind(kb);kb.atomic=function(location,bytes){const previous=this.target;this.target=path.basename(location);try{return atomic(location,bytes);}finally{this.target=previous;}};`;
async function crash(t,f,target='registry.json'){const c=child(t,f,instrumentation+`kb.fsync=function(fd){nativeFsync(fd);if(this.target===${JSON.stringify(target)}&&fs.fstatSync(fd).isFile())process.exit(23);};kb.register({datasetId:'d',sourceId:'crashed',path:'crashed.txt',bytes:Buffer.from('uncommitted')});`);
 const out=await c.done;assert.equal(out.code,23,out.output);return c.p.pid;}
async function waitFile(path){const end=Date.now()+10000;while(!fs.existsSync(path)){if(Date.now()>end)throw Error('child readiness timeout');await delay(20);}}
test('dead writer during registry fsync recovers without changing prior registry bytes and retains owner evidence',async t=>{
 const f=fixture(t),before=fs.readFileSync(join(f.root,'registry.json')),pid=await crash(t,f);
 assert.throws(()=>process.kill(pid,0),/ESRCH|no such process/i);
 const marker=fs.readFileSync(join(f.root,'.lock'));assert.equal(JSON.parse(marker).pid,pid);
 assert.deepEqual(fs.readFileSync(join(f.root,'registry.json')),before);
 const next=new KnowledgeBase(f.directory,'p');assert.deepEqual(next.list('d').map(s=>s.sourceId),['a']);
 const dead=fs.readdirSync(f.root).filter(n=>n.startsWith('.lock.dead-'));assert.equal(dead.length,1);
 assert.deepEqual(fs.readFileSync(join(f.root,dead[0])),marker);assert.ok(!fs.existsSync(join(f.root,'.lock')));
 next.register(options('b'));assert.deepEqual(next.list('d').map(s=>s.sourceId),['a','b']);
});
test('alive OS-locked writer is not preempted even after contender busy timeout',async t=>{
 const f=fixture(t),ready=join(f.directory,'ready'),release=join(f.directory,'release');
 const c=child(t,f,instrumentation+`let waited=false;kb.fsync=function(fd){nativeFsync(fd);if(!waited&&this.target==='registry.json'&&fs.fstatSync(fd).isFile()){waited=true;fs.writeFileSync(${JSON.stringify(ready)},'ready');const end=Date.now()+20000;while(!fs.existsSync(${JSON.stringify(release)})){if(Date.now()>end)process.exit(24);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);}}};kb.register({datasetId:'d',sourceId:'b',path:'b.txt',bytes:Buffer.from('alive writer')});`);
 await waitFile(ready);const marker=fs.readFileSync(join(f.root,'.lock'));
 try{assert.throws(()=>new KnowledgeBase(f.directory,'p'),/busy|locked/i);assert.deepEqual(fs.readFileSync(join(f.root,'.lock')),marker);assert.equal(c.p.exitCode,null);}
 finally{fs.writeFileSync(release,'release');}
 const out=await c.done;assert.equal(out.code,0,out.output);assert.deepEqual(new KnowledgeBase(f.directory,'p').list('d').map(s=>s.sourceId),['a','b']);
});
test('simultaneous dead-owner recoverers serialize and preserve both registrations',async t=>{
 const f=fixture(t);await crash(t,f);
 const a=child(t,f,`kb.register({datasetId:'d',sourceId:'b',path:'b.txt',bytes:Buffer.from('B')});`);
 const b=child(t,f,`kb.register({datasetId:'d',sourceId:'c',path:'c.txt',bytes:Buffer.from('C')});`);
 for(const out of await Promise.all([a.done,b.done]))assert.equal(out.code,0,out.output);
 assert.deepEqual(new KnowledgeBase(f.directory,'p').list('d').map(s=>s.sourceId),['a','b','c']);
 assert.equal(fs.readdirSync(f.root).filter(n=>n.startsWith('.lock.dead-')).length,1);
});
test('owner initialization crash before rename leaves only evidence temp and no unrecoverable lock',async t=>{
 const f=fixture(t),before=fs.readFileSync(join(f.root,'registry.json'));await crash(t,f,'.lock');
 assert.ok(!fs.existsSync(join(f.root,'.lock')));assert.ok(fs.readdirSync(f.root).some(n=>/^\.lock\..+\.tmp$/.test(n)));
 assert.deepEqual(fs.readFileSync(join(f.root,'registry.json')),before);
 new KnowledgeBase(f.directory,'p').register(options('b'));
});
test('ordinary operation exception cleans only its own marker and does not poison the alive process',t=>{
 const f=fixture(t);assert.throws(()=>f.kb.withLock(()=>{f.kb.atomic(join(f.root,'diagnostic.txt'),'evidence');throw Error('ordinary failure');}),/ordinary failure/);
 assert.ok(!fs.existsSync(join(f.root,'.lock')));f.kb.register(options('b'));
 assert.equal(f.kb.list('d').length,2);
});
test('corrupt authority with dead owner fails closed retaining registry and marker byte-for-byte',async t=>{
 const f=fixture(t);await crash(t,f);const marker=fs.readFileSync(join(f.root,'.lock')),bad=Buffer.from('{broken');
 fs.writeFileSync(join(f.root,'registry.json'),bad);assert.throws(()=>new KnowledgeBase(f.directory,'p'),/Corrupt authoritative/);
 assert.deepEqual(fs.readFileSync(join(f.root,'registry.json')),bad);assert.deepEqual(fs.readFileSync(join(f.root,'.lock')),marker);
 assert.equal(fs.readdirSync(f.root).filter(n=>n.startsWith('.lock.dead-')).length,0);
});
test('unknown legacy empty lock and corrupted or linked coordinator are never reset blindly',t=>{
 const f=fixture(t),registry=fs.readFileSync(join(f.root,'registry.json'));
 fs.writeFileSync(join(f.root,'.lock'),'');assert.throws(()=>new KnowledgeBase(f.directory,'p'),/legacy/);
 assert.equal(fs.statSync(join(f.root,'.lock')).size,0);assert.deepEqual(fs.readFileSync(join(f.root,'registry.json')),registry);
 fs.unlinkSync(join(f.root,'.lock'));
 const coordinator=join(f.root,'.lock.sqlite');fs.linkSync(coordinator,join(f.root,'coordinator-evidence'));
 assert.throws(()=>new KnowledgeBase(f.directory,'p'),/Unsafe.*link/);fs.unlinkSync(join(f.root,'coordinator-evidence'));
 const bad=Buffer.from('not a sqlite database');fs.writeFileSync(coordinator,bad);
 assert.throws(()=>new KnowledgeBase(f.directory,'p'));assert.deepEqual(fs.readFileSync(coordinator),bad);
 assert.deepEqual(fs.readFileSync(join(f.root,'registry.json')),registry);
});
