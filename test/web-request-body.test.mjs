import test from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {setImmediate as immediate} from 'node:timers/promises';
import {serveMainWeb} from '../src/runtime/host/web-service.ts';

const code='x'.repeat(43);
async function fixture(t){
 // Only the login body path is exercised; no Main, model, private profile or durable work is opened.
 const web=await serveMainWeb({service:{},workId:'body-test',conversationId:'body-test',accessCode:code,port:0});
 t.after(()=>web.close());
 const post=(bytes,{chunkBytes=8192,contentType='application/json',declared=false}={})=>new Promise((resolve,reject)=>{
  const req=request(web.localOrigin+'/api/login',{method:'POST',headers:{Origin:web.origin,'Content-Type':contentType,...(declared?{'Content-Length':bytes.length}:{})}},res=>{
   const chunks=[];res.on('data',chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,value:JSON.parse(Buffer.concat(chunks).toString())}));
  });req.on('error',reject);
  void(async()=>{try{for(let start=0;start<bytes.length;start+=chunkBytes){req.write(bytes.subarray(start,start+chunkBytes));await immediate();}req.end();}catch(error){req.destroy();reject(error);}})();
 });return {post};
}

test('HTTP body retains exact multibyte JSON across chunks and enforces actual and declared caps',async t=>{
 const f=await fixture(t),small=Buffer.from(JSON.stringify({code,note:'繁體😀𠮷'.repeat(300)}));
 for(const chunkBytes of [1,7,8192])assert.equal((await f.post(small,{chunkBytes})).status,200);
 const empty=JSON.stringify({code,padding:''}),exact=Buffer.from(JSON.stringify({code,padding:'x'.repeat(73728-Buffer.byteLength(empty))}));
 assert.equal(exact.length,73728);assert.equal((await f.post(exact)).status,200);
 const over=Buffer.concat([exact,Buffer.from(' ')]);
 for(const declared of [false,true])assert.deepEqual(await f.post(over,{declared}),{status:413,value:{error:'input-too-large'}});
});

test('HTTP body keeps object-only JSON and media-type rejection after chunk retention',async t=>{
 const f=await fixture(t);
 for(const text of ['', '[1]', 'null', '1', '{"code":'])assert.deepEqual(await f.post(Buffer.from(text)),{status:400,value:{error:'invalid-json'}});
 assert.deepEqual(await f.post(Buffer.from('{}'),{contentType:'text/plain'}),{status:415,value:{error:'json-required'}});
});
