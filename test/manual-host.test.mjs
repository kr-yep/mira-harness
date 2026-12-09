import test from 'node:test';
import assert from 'node:assert/strict';
import {switchHost,verifyPrivateServe,localLaunchUrl,chatUrl,stopHost,launchBrowser,openLocalChat} from '../scripts/manual-host.mjs';
import {validateQwenTopology} from '../scripts/qwen-service.mjs';

const p={config:'host.json',accessFile:'access.json',externalOrigin:'https://host.example.ts.net',port:8787};
const local={state:'running',origin:'http://127.0.0.1:8787',power:{mode:'system',state:'system'}};
const remote={state:'running',origin:p.externalOrigin,power:{mode:'service',state:'requested'}};
const offline={state:'offline'};
test('opening the private web address does not read a secret, log in or switch the host',async()=>{
  assert.equal(await chatUrl(p,remote,()=>{throw Error('must not send');}),p.externalOrigin);
  await assert.rejects(chatUrl(p,offline),/尚未啟動/);
  assert.equal(await chatUrl(p,local,async()=> 'local-ticket'),'local-ticket');
});
test('unconfirmed host stop does not stop Qwen',async()=>{
  const unknown={state:'stopping'};
  assert.equal(await stopHost({...p,qwenService:{}},async()=>unknown),unknown);
});
test('Qwen startup rejects egress and public model ports',()=>{
  const model={NetworkSettings:{Networks:{'qwen-vllm-internal':{}}},HostConfig:{PortBindings:{}}};
  const proxy={NetworkSettings:{Networks:{'qwen-vllm-internal':{},edge:{}}},HostConfig:{PortBindings:{'80/tcp':[{HostIp:'127.0.0.1',HostPort:'18020'}]}}};
  const network={Internal:true,Name:'qwen-vllm-internal'};
  validateQwenTopology([model,proxy],network);
  assert.throws(()=>validateQwenTopology([model,proxy],{...network,Internal:false}));
  assert.throws(()=>validateQwenTopology([{...model,NetworkSettings:{Networks:{bridge:{}}}},proxy],network));
  const publicProxy=structuredClone(proxy);publicProxy.HostConfig.PortBindings['80/tcp'][0].HostIp='0.0.0.0';
  assert.throws(()=>validateQwenTopology([model,publicProxy],network));
});
function manager(replies){
  const calls=[];
  return {calls,run:async(command,args)=>{calls.push({command,args});assert.ok(replies.length,'unexpected host action');return replies.shift();}};
}
test('private preflight requires matching online device, private HTTPS proxy and no Funnel',()=>{
  const status={BackendState:'Running',Self:{Online:true,DNSName:'host.example.ts.net.'}};
  const serve={TCP:{443:{HTTPS:true}},Web:{'host.example.ts.net:443':{Handlers:{'/':{Proxy:'http://127.0.0.1:8787'}}}}};
  assert.equal(verifyPrivateServe(p,status,serve).privateServeConfigured,true);
  assert.throws(()=>verifyPrivateServe(p,{...status,Self:{Online:false}},serve));
  assert.throws(()=>verifyPrivateServe(p,status,{...serve,TCP:{443:{HTTPS:false}}}));
  assert.throws(()=>verifyPrivateServe(p,status,{...serve,Web:{}}));
  assert.throws(()=>verifyPrivateServe(p,status,{...serve,AllowFunnel:{'host.example.ts.net:443':true}}));
  assert.throws(()=>verifyPrivateServe(p,status,{...serve,Foreground:{session:{Services:{other:{AllowFunnel:{'host.example.ts.net:443':true}}}}}}));
});
test('same-origin power mismatch leaves live work and GPU services untouched',async()=>{
 const m=manager([{...remote,power:{mode:'service',state:'unavailable'}}]);
 await assert.rejects(switchHost({...p,qwenService:{}},true,m.run,()=>{},()=>{throw Error('must not change GPU');}),/沒有停止現有工作/);
 assert.deepEqual(m.calls.map(c=>c.command),['status']);
});
test('GPU service stop follows confirmed host stop only',async()=>{
 const order=[];const result=await stopHost(p,async command=>{order.push(command);return {state:'stopped'};},async command=>{order.push('model-'+command);return {state:'stopped'};});
 assert.deepEqual(order,['stop','model-stop']);assert.equal(result.modelService.state,'stopped');
 const replacement={state:'stopped',replacementRunning:true};
 assert.equal(await stopHost(p,async()=>replacement,()=>{throw Error('must not stop model');}),replacement);
});
test('failed preflight leaves the current service untouched',async()=>{
  const m=manager([]);await assert.rejects(switchHost(p,true,m.run,()=>{throw Error('preflight');}),/preflight/);
  assert.equal(m.calls.length,0);
});
test('switch waits for confirmed stop and verifies actual origin and power after start',async()=>{
  const m=manager([local,{state:'stopped'},{state:'running'},remote]);
  assert.deepEqual(await switchHost(p,true,m.run,()=>{}),remote);
  assert.deepEqual(m.calls.map(c=>c.command),['status','stop','start','status']);
  assert.deepEqual(m.calls[2].args,['--config','host.json','--access-file','access.json','--port','8787',
    '--keep-awake','service','--external-origin',p.externalOrigin]);
});
test('unknown stop or replacement never starts another host; unknown start never retries',async()=>{
  for(const stopped of [{state:'stop-unconfirmed'},{state:'stopping'},{state:'stopped',replacementRunning:true}]){
    const m=manager([local,stopped]);await assert.rejects(switchHost(p,true,m.run,()=>{}));
    assert.deepEqual(m.calls.map(c=>c.command),['status','stop']);
  }
  const m=manager([offline,{state:'startup-unconfirmed'}]);
  await assert.rejects(switchHost(p,true,m.run,()=>{}));assert.deepEqual(m.calls.map(c=>c.command),['status','start']);
});
test('matching live state is reused, mismatching post-start power is not called success',async()=>{
  const m=manager([remote]);assert.deepEqual(await switchHost(p,true,m.run,()=>{}),remote);
  assert.deepEqual(m.calls.map(c=>c.command),['status']);
  const bad=manager([offline,{state:'running'},{...remote,power:{mode:'service',state:'unavailable'}}]);
  await assert.rejects(switchHost(p,true,bad.run,()=>{}),/主機狀態與要求不符/);
});
test('local mode drops external origin and restores system power without touching Tailscale',async()=>{
  const m=manager([remote,{state:'stopped'},{state:'running'},local]);
  assert.deepEqual(await switchHost(p,false,m.run,()=>{throw Error('not needed');}),local);
  assert.deepEqual(m.calls[2].args,['--config','host.json','--access-file','access.json','--port','8787','--keep-awake','system']);
});
test('local launch exchanges credentials only at the verified loopback origin and returns a one-use fragment',async()=>{
  const code='c'.repeat(43),ticket='t'.repeat(43);let count=0;
  const request=async(url,options)=>{count++;assert.equal(url,local.origin+'/api/local-launch');
    assert.equal(options.redirect,'error');assert.equal(options.headers.Origin,local.origin);
    assert.equal(JSON.parse(options.body).code,code);return {ok:true,json:async()=>({ticket})};};
  const url=await localLaunchUrl(p,local,request,async()=>({code}));
  assert.equal(url,local.origin+'/#launch='+ticket);assert.ok(!url.includes(code));assert.equal(count,1);
  for(const status of [offline,remote,{...local,origin:'http://evil.invalid'}])
    await assert.rejects(localLaunchUrl(p,status,()=>{throw Error('must not send');},()=>{throw Error('must not read');}),/本機模式/);
});
test('local launch refuses redirects/errors and malformed tickets without including secrets in errors',async()=>{
  const read=async()=>({code:'c'.repeat(43)});
  await assert.rejects(localLaunchUrl(p,local,async()=>{throw Error('secret');},read),/無法建立本機連線/);
  await assert.rejects(localLaunchUrl(p,local,async()=>({ok:false}),read),/主機已更新/);
  await assert.rejects(localLaunchUrl(p,local,async()=>({ok:true,json:async()=>({ticket:'bad&code=secret'})}),read),/回條無效/);
});
test('openLocalChat launches configured browser or explorer in foreground without leaking local tickets',async()=>{
  const spawned=[];
  const fakeSpawn=(cmd,args,opts)=>{
    spawned.push({cmd,args,opts});
    let unrefCalled=false;
    return {once:(event,fn)=>{if(event==='spawn')queueMicrotask(fn);},unref:()=>{unrefCalled=true;},get unrefCalled(){return unrefCalled;}};
  };
  await launchBrowser('https://host.example.ts.net','C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',fakeSpawn);
  await launchBrowser('https://host.example.ts.net',undefined,fakeSpawn);
  assert.deepEqual(spawned,[
    {cmd:'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',args:['https://host.example.ts.net'],opts:{shell:false,stdio:'ignore'}},
    {cmd:'explorer.exe',args:['https://host.example.ts.net'],opts:{shell:false,stdio:'ignore'}},
  ]);
  const logs=[],origLog=console.log;console.log=(...a)=>logs.push(a.join(' '));
  try{
    const launched=[];
    await openLocalChat({...p,browser:'C:\\chrome.exe'},remote,{launch:async(url,browser)=>launched.push({url,browser})});
    await openLocalChat(p,local,{launch:async(url,browser)=>launched.push({url,browser}),local:async()=>`${local.origin}/#launch=secret-ticket`});
    assert.deepEqual(launched,[
      {url:p.externalOrigin,browser:'C:\\chrome.exe'},
      {url:`${local.origin}/#launch=secret-ticket`,browser:undefined},
    ]);
    assert.match(logs[0],new RegExp(p.externalOrigin.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    assert.match(logs[1],new RegExp(local.origin.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));
    assert.equal(logs[1].includes('secret-ticket'),false);
  }finally{console.log=origLog;}
});
