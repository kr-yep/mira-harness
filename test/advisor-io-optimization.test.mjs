import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readAdvisorEvents} from '../scripts/claude-advisor-events.mjs';
import {captureClaudeAdvisorOutput} from '../scripts/claude-advisor-result.mjs';

function fixture(t){const dir=fs.mkdtempSync(join(tmpdir(),'mira-advisor-page-'));fs.mkdirSync(join(dir,'events'));
 t.after(()=>{assert.ok(dir.startsWith(join(tmpdir(),'mira-advisor-page-')));fs.rmSync(dir,{recursive:true,force:true});});
 const path=join(dir,'events','page.jsonl');return {dir,path,read:(after=0)=>readAdvisorEvents(dir,'page',after)};}
const line=(sequence,text='x',requestId='page')=>JSON.stringify({requestId,sequence,text})+'\n';

test('chunked event reader preserves Unicode split across chunks, CRLF and incomplete UTF-8 tails',t=>{
 const f=fixture(t);const prefix='{"requestId":"page","sequence":1,"text":"';
 const text='x'.repeat(65535-Buffer.byteLength(prefix))+'中😀';
 fs.writeFileSync(f.path,prefix+text+'"}\r\n');assert.equal(f.read().events[0].text,text);
 const second=Buffer.from(line(2,'中😀'));const split=second.indexOf(Buffer.from('中'))+1;
 fs.appendFileSync(f.path,second.subarray(0,split));const first=f.read(1);
 assert.equal(first.incompleteTail,true);assert.equal(first.events.length,0);assert.equal(first.nextCursor,1);
 fs.appendFileSync(f.path,second.subarray(split));const next=f.read(1);
 assert.equal(next.incompleteTail,false);assert.deepEqual(next.events,[{requestId:'page',sequence:2,text:'中😀'}]);
 fs.writeFileSync(f.path,'');assert.equal(f.read().incompleteTail,true);
 fs.writeFileSync(f.path,line(1).trimEnd());assert.equal(f.read().incompleteTail,true);assert.deepEqual(f.read().events,[]);
});

test('a poll observes its opened byte boundary; concurrent completed and partial appends wait for the next poll',t=>{
 const f=fixture(t),original=fs.readSync;fs.writeFileSync(f.path,line(1));let appended=false;
 fs.readSync=function(...args){if(!appended){appended=true;fs.appendFileSync(f.path,line(2)+'{"requestId":"page","sequence":3,"text":"');}return original.apply(this,args);};syncBuiltinESMExports();
 let first;try{first=f.read();}finally{fs.readSync=original;syncBuiltinESMExports();}
 assert.deepEqual(first.events.map(e=>e.sequence),[1]);assert.equal(first.nextCursor,1);assert.equal(first.incompleteTail,false);
 const second=f.read(first.nextCursor);assert.deepEqual(second.events.map(e=>e.sequence),[2]);assert.equal(second.incompleteTail,true);
 fs.appendFileSync(f.path,'中"}\n');assert.deepEqual(f.read(second.nextCursor).events.map(e=>e.sequence),[3]);
});

test('first over-page record is parsed and sequence-validated before hasMore; later records wait for the next page',t=>{
 const f=fixture(t);const full=Array.from({length:64},(_,i)=>line(i+1)).join('');
 fs.writeFileSync(f.path,full+line(64));assert.throws(()=>f.read(),/advisor-event-log-invalid/);
 fs.writeFileSync(f.path,full+'{bad}\n');assert.throws(()=>f.read(),SyntaxError);
 fs.writeFileSync(f.path,full+line(65,'x','foreign'));assert.throws(()=>f.read(),/advisor-event-log-invalid/);
 fs.writeFileSync(f.path,full+line(65)+'{bad}\n');const page=f.read();assert.equal(page.events.length,64);assert.equal(page.hasMore,true);assert.equal(page.nextCursor,64);
 assert.throws(()=>f.read(page.nextCursor),SyntaxError);
 fs.writeFileSync(f.path,line(1,'x'.repeat(256*1024)));const oversized=f.read();assert.deepEqual(oversized.events,[]);assert.equal(oversized.nextCursor,0);assert.equal(oversized.hasMore,true);
 fs.writeFileSync(f.path,line(1,'中'.repeat(1024*1024)));const spanning=f.read();assert.deepEqual(spanning.events,[]);assert.equal(spanning.hasMore,true);assert.equal(spanning.incompleteTail,false);
 fs.truncateSync(f.path,32*1024*1024+1);assert.throws(()=>f.read(),/advisor-event-log-limit/);
});

for(const phase of ['prefix','tail'])test(`event file truncation during ${phase} observation rejects instead of returning a cursor`,t=>{
 const f=fixture(t);fs.writeFileSync(f.path,Array.from({length:1000},(_,i)=>line(i+1,'x'.repeat(4096))).join(''));
 const originalRead=fs.readSync,originalClose=fs.closeSync;let truncated=false,closed=0,observedFd;
 fs.readSync=function(fd,buffer,offset,length,position){
  observedFd=fd;
  if(!truncated&&(phase==='prefix'||length===1)){truncated=true;fs.truncateSync(f.path,phase==='prefix'?3:0);}
  return originalRead.call(this,fd,buffer,offset,length,position);
 };
 fs.closeSync=function(...args){if(args[0]===observedFd)closed++;return originalClose.apply(this,args)};syncBuiltinESMExports();
 try{assert.throws(()=>f.read(),/advisor-event-log-changed/);assert.equal(truncated,true);assert.equal(closed,1);}
 finally{fs.readSync=originalRead;fs.closeSync=originalClose;syncBuiltinESMExports();}
});

test('bounded raw capture preserves the original UTF-8 prefix and byte counters including surrogate boundaries',()=>{
 const originalPrefix=value=>{const bytes=Buffer.from(value);let end=Math.min(bytes.length,65536);while(end>0&&(bytes[end]&0xc0)===0x80)end--;return bytes.subarray(0,end).toString('utf8')};
 for(const value of ['', 'x'.repeat(65535)+'😀tail','中'.repeat(65536),'x'.repeat(65536)+'\ud800','x'.repeat(65534)+'\ud800tail','😀'.repeat(40000)]){
  const result=captureClaudeAdvisorOutput(value,value);
  assert.equal(result.stdout,originalPrefix(value));assert.equal(result.stderr,originalPrefix(value));
  assert.equal(result.outputCapture.stdoutBytes,Buffer.byteLength(value));assert.equal(result.outputCapture.stderrBytes,Buffer.byteLength(value));
  assert.equal(result.outputCapture.stdoutTruncated,Buffer.byteLength(value)>65536);assert.ok(Buffer.byteLength(result.stdout)<=65536);
 }
 assert.deepEqual(captureClaudeAdvisorOutput(null,3),{stdout:'',stderr:'',outputCapture:{retainedByteLimitPerStream:65536,stdoutBytes:0,stderrBytes:0,stdoutTruncated:false,stderrTruncated:false}});
});
