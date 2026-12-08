import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve,join} from 'node:path';
import {launchWindowsBackgroundHost} from '../src/runtime/host/windows-background-host.mjs';
const params={args:['script with space.mjs','--config','a"b\\'],cwd:'C:/synthetic',log:'C:/synthetic/log'};
test('independent host launch keeps arguments structured and waits for authenticated readiness',async()=>{
  let launches=0,reads=0;
  const result=await launchWindowsBackgroundHost({...params,launch:async(executable,args,options)=>{
    launches++;assert.ok(executable.endsWith('powershell.exe'));assert.equal(options.windowsHide,true);
    assert.deepEqual(JSON.parse(Buffer.from(args.at(-1),'base64').toString()).args,params.args);
    return {stdout:JSON.stringify({pid:process.pid,independent:true})};
  },status:async()=>({state:++reads===1?'starting':'running',pid:process.pid,instanceId:'same'}),pause:async()=>{}});
  assert.equal(launches,1);assert.equal(reads,2);assert.equal(result.instanceId,'same');
});
test('helper timeout remains unknown and never starts a fallback or probes a guessed PID',async()=>{
  let launches=0;const result=await launchWindowsBackgroundHost({...params,launch:async()=>{launches++;throw Object.assign(Error('timeout'),{killed:true})},status:()=>{throw Error('not called')}});
  assert.equal(result.state,'startup-unconfirmed');assert.equal(result.pid,undefined);assert.equal(launches,1);
});
test('different live host cannot be claimed as the launched host',async()=>{
  let probes=0,waits=0;
  await assert.rejects(launchWindowsBackgroundHost({...params,launch:async()=>({stdout:JSON.stringify({pid:process.pid,independent:true})}),
    status:async()=>({state:'running',pid:process.pid+1}),pause:async()=>{waits++;},
    probe:()=>{if(++probes===3)throw {code:'ESRCH'};}}),/already-running/);
  assert.equal(probes,3);assert.equal(waits,2);
});

test('live or inaccessible competing child remains unknown at the original deadline',async()=>{
  for(const inaccessible of [false,true]){
    let clock=0,launches=0;
    const result=await launchWindowsBackgroundHost({...params,
      launch:async()=>{launches++;return {stdout:JSON.stringify({pid:process.pid,independent:true})};},
      status:async()=>({state:'running',pid:process.pid+1}),
      probe:()=>{if(inaccessible)throw {code:'EPERM'};},now:()=>clock,pause:async()=>{clock+=5000;}});
    assert.equal(result.state,'startup-unconfirmed');assert.equal(result.pid,process.pid);assert.equal(launches,1);
    assert.equal(clock,60000);
  }
});

test('a competing lease can disappear before this child becomes the authenticated host',async()=>{
  let reads=0;
  const result=await launchWindowsBackgroundHost({...params,
    launch:async()=>({stdout:JSON.stringify({pid:process.pid,independent:true})}),
    status:async()=>++reads===1?{state:'running',pid:process.pid+1}:{state:'running',pid:process.pid,instanceId:'new'},
    probe:()=>{},pause:async()=>{}});
  assert.equal(result.state,'running');assert.equal(result.instanceId,'new');assert.equal(reads,2);
});
test('readiness deadline preserves the launched PID and does not retry',async()=>{
  let clock=0,launches=0;const result=await launchWindowsBackgroundHost({...params,launch:async()=>{launches++;return {stdout:JSON.stringify({pid:process.pid,independent:true})}},
    status:async()=>({state:'offline'}),now:()=>clock,pause:async()=>{clock+=5000}});
  assert.equal(result.state,'startup-unconfirmed');assert.equal(result.pid,process.pid);assert.equal(launches,1);
});

test('slow admission after twenty seconds confirms the original host without relaunch',async()=>{
  let clock=0,launches=0;
  const result=await launchWindowsBackgroundHost({...params,now:()=>clock,pause:async()=>{clock+=5000;},
    launch:async(_executable,_args,options)=>{launches++;assert.equal(options.timeout,60000);return {stdout:JSON.stringify({pid:process.pid,independent:true})};},
    status:async()=>clock<20000?{state:'offline'}:{state:'running',pid:process.pid,instanceId:'slow-original'},probe:()=>{},
  });
  assert.equal(result.instanceId,'slow-original');assert.equal(clock,20000);assert.equal(launches,1);
});
test('transient control observation rechecks the same launch without another process',async()=>{
  let launches=0,reads=0;
  const result=await launchWindowsBackgroundHost({...params,launch:async()=>{launches++;return {stdout:JSON.stringify({pid:process.pid,independent:true})}},
    status:async()=>{if(++reads===1)throw Error('host-control-timeout');return {state:'running',pid:process.pid,instanceId:'same'}},pause:async()=>{}});
  assert.equal(result.state,'running');assert.equal(launches,1);assert.equal(reads,2);
});
test('malformed or missing helper receipt stays unknown after one launch',async()=>{
  for(const stdout of ['not-json','null','{}','[]','1','']){
    let launches=0;const result=await launchWindowsBackgroundHost({...params,launch:async()=>{launches++;return {stdout}},status:()=>{throw Error('must not guess PID')}});
    assert.equal(result.state,'startup-unconfirmed');assert.equal(result.pid,undefined);assert.equal(launches,1);
  }
});
test('only structured pre-create errors prove launch failure and expose an allowlisted reason',async()=>{
  const stderr=JSON.stringify({kind:'windows-host-launch-failed',phase:'pre-create',reason:'host-background-create-failed:5'});
  await assert.rejects(launchWindowsBackgroundHost({...params,launch:async()=>{throw {code:1,stderr}},status:()=>{throw Error('must not probe')}}),/host-start-failed:host-background-create-failed:5/);
  for(const diagnostic of [stderr.replace('pre-create','post-create'),'private-token-do-not-echo',JSON.stringify({kind:'windows-host-launch-failed',phase:'pre-create',reason:'private-token-do-not-echo'})]){
    const result=await launchWindowsBackgroundHost({...params,launch:async()=>{throw {code:1,stderr:diagnostic}},status:()=>{throw Error('must not probe')}});
    assert.equal(result.state,'startup-unconfirmed');assert.ok(!JSON.stringify(result).includes('private-token'));
  }
});
test('missing helper executable is a definite pre-launch failure',async()=>{
  await assert.rejects(launchWindowsBackgroundHost({...params,launch:async()=>{throw {code:'ENOENT'}},status:()=>{throw Error('must not probe')}}),/windows-launcher-unavailable/);
});
test('absent launched PID fails; inaccessible PID remains unknown without identity assumptions',async()=>{
  const launch=async()=>({stdout:JSON.stringify({pid:process.pid,independent:true})}),status=async()=>({state:'offline'});
  await assert.rejects(launchWindowsBackgroundHost({...params,launch,status,probe:()=>{throw {code:'ESRCH'}}}),/host-start-failed/);
  let clock=0;const result=await launchWindowsBackgroundHost({...params,launch,status,probe:()=>{throw {code:'EPERM'}},now:()=>clock,pause:async()=>{clock+=5000}});
  assert.equal(result.state,'startup-unconfirmed');assert.equal(result.pid,process.pid);
});
test('unknown broker receipt keeps only a generated path in the trusted log directory',async()=>{
  const directory=resolve('synthetic'),log=join(directory,'host.log'),name='.host-launch-12345678-1234-1234-1234-123456789abc.json';
  for(const launchReceipt of [join(directory,name),join(directory,'..',name),join(directory,'private-token')]){
    const result=await launchWindowsBackgroundHost({...params,log,launch:async()=>({stdout:JSON.stringify({state:'startup-unconfirmed',launchReceipt,secret:'never-return'})}),status:()=>{throw Error('no known PID')}});
    assert.equal(result.state,'startup-unconfirmed');assert.equal(result.launchReceipt,launchReceipt===join(directory,name)?launchReceipt:undefined);
    assert.ok(!JSON.stringify(result).includes('never-return'));
  }
});
test('a verified broker create error remains definite without logging arbitrary stderr',async()=>{
  const stderr=JSON.stringify({kind:'windows-host-launch-failed',phase:'pre-create',reason:'host-broker-create-failed:2'});
  await assert.rejects(launchWindowsBackgroundHost({...params,launch:async()=>{throw {code:1,stderr}},status:()=>{throw Error('not launched')}}),/host-start-failed:host-broker-create-failed:2/);
});
