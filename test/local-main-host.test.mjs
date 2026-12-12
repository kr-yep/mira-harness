import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMainConnection} from '../src/runtime/providers/main-connection.ts';
import {openMain} from '../src/runtime/main/main.ts';

async function setup(t,respond,profile={}){
  const packets=[],server=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    if(req.url==='/apply-template'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({prompt:'rendered fixture'}));return;}
    if(req.url==='/tokenize'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({tokens:Array(100).fill(1)}));return;}
    packets.push(JSON.parse(Buffer.concat(chunks)));
    respond(req,res,packets);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const directory=mkdtempSync(join(tmpdir(),'mira-local-journal-'));
  const connection=createMainConnection({provider:'local-openai',localMain:{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
    model:'Qwen3.8-27B',contextWindow:32768,maxTokens:256,reasoning:'none',...profile}});
  const streamed=[];const models=new Proxy(connection.models,{get(target,key){
    if(key==='streamSimple')return (model,context,options)=>{streamed.push(options);return target.streamSimple(model,context,options);};
    const value=target[key];return typeof value==='function'?value.bind(target):value;
  }});
  const options={directory,workId:'local',...connection,models,connectionProfile:connection.configIdentity,thinking:profile.reasoning??'none',sources:[],
    ...(profile.requestTimeoutMs!==undefined?{localRequestTimeoutMs:profile.requestTimeoutMs}:{}),
    grant:{id:'local-test',provider:'local-openai',model:'Qwen3.8-27B',maxCalls:4,expiresAt:Date.now()+60000}};
  let main=await openMain(options);
  t.after(async()=>{await main.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});});
  return {options,packets,streamed,get main(){return main;},async reopen(){await main.close();main=await openMain(options);}};
}
function finish(res,usage={prompt_tokens:100,completion_tokens:12,total_tokens:112}){
  res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({model:'Qwen3.8-27B',usage,choices:[{
    finish_reason:'stop',message:{role:'assistant',content:'完成'}}]}));
}
test('local transport runs through durable Main admission, receipts and replay fencing',async t=>{
  const f=await setup(t,(_req,res)=>finish(res));
  const result=await f.main.run('request','請回答');assert.equal(result.state,'answered',JSON.stringify({result,status:f.main.status()}));
  assert.equal(f.packets.length,1);assert.equal(f.main.status().calls[0].state,'completed');
  await f.reopen();assert.deepEqual(await f.main.run('request','請回答'),result);assert.equal(f.packets.length,1);
  await f.main.close();
});
test('missing local usage stays unknown and reopening cannot send the same input again',async t=>{
  const f=await setup(t,(_req,res)=>finish(res,null));
  assert.equal((await f.main.run('unknown','請回答')).state,'blocked');
  assert.equal(f.main.status().calls[0].state,'reconciled-sent-unknown');assert.equal(f.packets.length,1);
  await f.reopen();assert.equal((await f.main.run('unknown','請回答')).state,'blocked');assert.equal(f.packets.length,1);
});
test('in-flight local abort is preserved without retry after reopen',async t=>{
  let sent;const received=new Promise(resolve=>{sent=resolve;});
  const f=await setup(t,()=>sent());const controller=new AbortController();
  const running=f.main.run('abort','請回答',controller.signal);
  await Promise.race([received,new Promise((_,reject)=>{const timer=setTimeout(()=>{controller.abort();reject(Error('local-packet-not-sent'));},3000);timer.unref();})]);controller.abort();
  assert.equal((await running).state,'blocked');assert.equal(f.main.status().calls[0].state,'reconciled-sent-unknown');
  await f.reopen();assert.equal((await f.main.run('abort','請回答')).state,'blocked');assert.equal(f.packets.length,1);
});

test('local Main passes opted-in thirty-minute deadline to actual Models hook and fences deadline-only reopening',async t=>{
  const {ClientRequest}=await import('node:http'),original=ClientRequest.prototype.setTimeout,seen=[];
  t.mock.method(ClientRequest.prototype,'setTimeout',function(ms,cb){seen.push(ms);return original.call(this,ms,cb);});
  const f=await setup(t,(_req,res)=>finish(res),{reasoning:'xhigh',sampling:'qwen3.8-official-v1',contextWindow:98304,maxTokens:32768,requestTimeoutMs:1800000});
  assert.equal((await f.main.run('long','reply after reasoning')).state,'answered');
  assert.equal(f.streamed.length,1);assert.equal(f.streamed[0].timeoutMs,1800000);assert.equal(f.streamed[0].reasoning,'xhigh');
  assert.ok(seen.includes(1800000));assert.ok(seen.includes(15000));assert.equal(f.packets[0].requestTimeoutMs,undefined);
  const before=f.streamed.length;await f.reopen();await f.main.run('long','reply after reasoning');assert.equal(f.streamed.length,before);
  await f.main.close();
});

test('omitted local deadline retains actual Main default while cloud and invalid overrides fail before dispatch',async t=>{
  const none=await setup(t,(_req,res)=>finish(res));await none.main.run('legacy','reply');assert.equal(none.streamed[0].timeoutMs,120000);
  const thinking=await setup(t,(_req,res)=>finish(res),{reasoning:'medium'});await thinking.main.run('legacy','reply');assert.equal(thinking.streamed[0].timeoutMs,600000);
  for(const localRequestTimeoutMs of [99,1800001,'1800000',null])
    await assert.rejects(openMain({...none.options,localRequestTimeoutMs}),/invalid-local-main-request-timeout/);
  await assert.rejects(openMain({...none.options,grant:{...none.options.grant,provider:'openai-codex',model:'gpt-6-sol'},localRequestTimeoutMs:1800000}),/invalid-local-main-request-timeout/);
  await assert.rejects(openMain({...none.options,mainModel:'other',localRequestTimeoutMs:1800000}),/invalid-local-main-request-timeout/);
  assert.equal(none.streamed.length,1);
});
