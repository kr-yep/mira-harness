import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough,Writable} from 'node:stream';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {readCodexCliUsage} from '../src/usage/codex-cli-usage.mjs';
import {readPiOpenAIUsage} from '../src/usage/provider-usage.mjs';
import {ProviderUsageMonitor} from '../src/runtime/usage/provider-usage-monitor.ts';
import {reserveDecision} from '../src/runtime/usage/quota-reserve.ts';
const fixture=()=>JSON.parse(readFileSync(new URL('./fixtures/codex-cli-usage-0.164.0.json',import.meta.url),'utf8'));
const base={executable:'C:/native/codex.exe',expectedAccountId:'private-native-id',now:()=>1800000000000};
function fakeProcess(onRequest,{ignoreEnd=false}={}){
 const child=new EventEmitter(),requests=[];let kills=0;
 child.stdout=new PassThrough();child.stderr=new PassThrough();
 child.kill=()=>{kills++;queueMicrotask(()=>child.emit('exit',null));return true;};
 child.stdin=new Writable({write(chunk,encoding,done){const r=JSON.parse(chunk.toString());requests.push(r);onRequest?.(r,child);done();},
  final(done){if(!ignoreEnd)queueMicrotask(()=>child.emit('exit',0));done();}});
 const spawnProcess=(executable,args,options)=>{assert.equal(executable,base.executable);assert.deepEqual(args,['app-server','--stdio']);
  assert.equal(options.windowsHide,true);return child;};
 return {child,spawnProcess,requests,get kills(){return kills;}};
}
function reply(r,child,data=fixture()){
 if(r.method==='initialized')return;
 const result=r.method==='initialize'?{}:r.method==='account/read'?data.account:data.usage;
 child.stdout.write(JSON.stringify({id:r.id,result})+'\n');
}
test('real RPC path accepts only responses and preserves UTF-8 split across output chunks',async()=>{
 const data=fixture();data.usage.accountId='使用者-fixture';
 const p=fakeProcess((r,c)=>{
  if(r.method==='account/read')c.stdout.write(JSON.stringify({id:r.id,method:'server/request',params:{}})+'\n');
  if(r.method!=='account/rateLimits/read'){reply(r,c,data);return;}
  const bytes=Buffer.from(JSON.stringify({id:r.id,result:data.usage})+'\n'),cut=bytes.indexOf(Buffer.from('使'))+1;
  c.stdout.write(bytes.subarray(0,cut));c.stdout.write(bytes.subarray(cut));
 });
 const r=await readCodexCliUsage({...base,expectedAccountId:data.usage.accountId,spawnProcess:p.spawnProcess});
 assert.equal(r.state,'observed');assert.equal(r.windows[0].usedPercent,84);
 assert.deepEqual(p.requests.map(r=>r.method),['initialize','initialized','account/read','account/rateLimits/read']);
 assert.deepEqual(p.requests[2].params,{refreshToken:false});assert.equal(p.kills,0);
 assert.ok(!JSON.stringify(r).includes('fixture@example.invalid'));assert.ok(!JSON.stringify(r).includes(data.usage.accountId));
});
test('real RPC failures return no partial capacity or sensitive subprocess output',async()=>{
 const cases=[(r,c)=>c.emit('exit',1),(r,c)=>c.emit('error',Error('PRIVATE')),
  (r,c)=>c.stdout.write('PRIVATE invalid json\n'),(r,c)=>c.stdout.write(JSON.stringify({id:r.id,error:{message:'PRIVATE'}})+'\n'),
  (r,c)=>c.stdout.write('x'.repeat(262145)),(r,c)=>c.stderr.write('x'.repeat(262145)),
  (r,c)=>c.stdout.emit('error',Error('PRIVATE')),(r,c)=>c.stderr.emit('error',Error('PRIVATE'))];
 for(const trigger of cases){const p=fakeProcess(trigger);const r=await readCodexCliUsage({...base,spawnProcess:p.spawnProcess});
  assert.equal(r.state,'unavailable');assert.deepEqual(r.windows,[]);assert.ok(!JSON.stringify(r).includes('PRIVATE'));}
 const thrown=await readCodexCliUsage({...base,spawnProcess:()=>{throw Error('PRIVATE');}});assert.equal(thrown.state,'unavailable');
 const p=fakeProcess();p.child.stdin=null;assert.equal((await readCodexCliUsage({...base,spawnProcess:p.spawnProcess})).state,'unavailable');assert.equal(p.kills,1);
});
test('abort before and during the RPC does not infer or leave a pending query',async()=>{
 const aborted=await readCodexCliUsage({...base,signal:AbortSignal.abort(),spawnProcess:()=>assert.fail('must not spawn')});
 assert.equal(aborted.state,'unavailable');
 const control=new AbortController(),p=fakeProcess(),pending=readCodexCliUsage({...base,signal:control.signal,spawnProcess:p.spawnProcess});
 control.abort();const r=await pending;assert.equal(r.state,'unavailable');assert.equal(p.kills,1);
});
test('real 30-second query deadline fails closed without a real-time wait',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const p=fakeProcess(),pending=readCodexCliUsage({...base,spawnProcess:p.spawnProcess});
 t.mock.timers.tick(30000);assert.equal((await pending).state,'unavailable');assert.equal(p.kills,1);
});
test('successful RPC closes an uncooperative child after the two-second grace period',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const p=fakeProcess(reply,{ignoreEnd:true});let complete=false;
 const pending=readCodexCliUsage({...base,spawnProcess:p.spawnProcess}).then(r=>{complete=true;return r;});
 await new Promise(setImmediate);t.mock.timers.tick(1999);assert.equal(complete,false);
 t.mock.timers.tick(1);assert.equal((await pending).state,'observed');assert.equal(p.kills,1);
});
test('Pi identity, native RPC, cache normalization and reserve gate reject a malformed window end to end',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-codex-quota-'));
 t.after(()=>{assert.equal(dirname(resolve(dir)),resolve(tmpdir()));rmSync(dir,{recursive:true,force:true});});
 const token=`a.${Buffer.from(JSON.stringify({'https://api.openai.com/auth':{chatgpt_account_id:base.expectedAccountId}})).toString('base64url')}.z`;
 for(const [label,secondary] of [['known',null],['bad',false]]){
  const d=fixture();d.usage.rateLimitsByLimitId.codex.primary.usedPercent=10;d.usage.rateLimitsByLimitId.codex.secondary=secondary;
  const p=fakeProcess((r,c)=>reply(r,c,d));
  const monitor=new ProviderUsageMonitor(join(dir,label+'.json'),async()=>({openai:await readPiOpenAIUsage({piCli:'C:/pi/cli.js',codexUsageCli:base.executable,now:base.now,
   execute:async()=>({stdout:JSON.stringify({status:'ready',provider:'openai-codex',authType:'oauth',credentials:token})}),
   readCodexUsage:args=>readCodexCliUsage({...args,spawnProcess:p.spawnProcess})})}),undefined,base.now);
  assert.equal(reserveDecision(await monitor.refresh(),'openai').ok,label==='known');await monitor.close();
 }
});
