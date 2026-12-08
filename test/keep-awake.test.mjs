import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';
import {openPowerHelper,manageKeepAwake} from '../src/runtime/host/keep-awake.mjs';

function fixture(){
  const listeners=new Set(),changes=[];let closed=false,healthy=true;
  const service={activeWorkCount:0,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
    count(n){this.activeWorkCount=n;for(const fn of listeners)fn();}};
  const helper={async set(active){changes.push(active);},healthy:()=>healthy,async close(){closed=true;}};
  return {service,helper,changes,listeners,get closed(){return closed;},fail:()=>{healthy=false;}};
}

test('keep-awake modes follow active work, avoid duplicate acquisition and release on close',async()=>{
  const f=fixture();let opens=0;const open=async()=>{opens++;return f.helper;};
  const system=await manageKeepAwake('system',f.service,open);assert.equal(opens,0);await system.close();
  await assert.rejects(manageKeepAwake('other',f.service,open),/invalid-keep-awake/);
  const working=await manageKeepAwake('working',f.service,open);assert.deepEqual(f.changes,[]);
  f.service.count(1);await working.flush();assert.deepEqual(f.changes,[true]);
  f.service.count(2);await working.flush();assert.deepEqual(f.changes,[true]);
  f.service.count(0);await working.flush();assert.deepEqual(f.changes,[true,false]);
  f.service.count(1);await working.flush();assert.equal(working.status().state,'requested');
  f.fail();assert.equal(working.status().state,'unavailable');await working.close();assert.equal(f.closed,true);assert.equal(f.listeners.size,0);
  const other=fixture(),always=await manageKeepAwake('service',other.service,async()=>other.helper);
  assert.deepEqual(other.changes,[true]);other.service.count(0);await always.flush();assert.deepEqual(other.changes,[true]);await always.close();
});

test('a failed keep-awake transition becomes visible and is not silently retried',async()=>{
  const f=fixture();let attempts=0;f.helper.set=async()=>{attempts++;throw Error('native failure');};
  const power=await manageKeepAwake('working',f.service,async()=>f.helper);
  f.service.count(1);await power.flush();assert.equal(power.status().state,'unavailable');assert.equal(f.closed,true);
  f.service.count(2);await power.flush();assert.equal(attempts,1);await power.close();
});

test('Windows helper acknowledges actual power requests and exits when its input closes',{skip:process.platform!=='win32'},async t=>{
  const helper=await openPowerHelper();t.after(()=>helper.close());
  await helper.set(true);await helper.set(true);assert.equal(helper.healthy(),true);
  await helper.set(false);await helper.set(true);await helper.close();assert.equal(helper.healthy(),false);
  await assert.rejects(helper.set(true),/closed/);
});

test('abrupt parent death closes the helper pipe and releases its process',{skip:process.platform!=='win32',timeout:20000},async t=>{
  const module=new URL('../src/runtime/host/keep-awake.mjs',import.meta.url).href;
  const code=`import {openPowerHelper} from ${JSON.stringify(module)};const helper=await openPowerHelper();await helper.set(true);console.log(helper.pid);setInterval(()=>{},1000);`;
  const parent=spawn(process.execPath,['--input-type=module','-e',code],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let helperPid;const closed=new Promise(resolve=>parent.once('close',resolve));
  t.after(async()=>{parent.kill();await closed;if(helperPid){try{process.kill(helperPid);}catch{}}});
  const lines=createInterface({input:parent.stdout});let diagnostics='';parent.stderr.on('data',text=>{diagnostics+=text;});
  const first=await Promise.race([new Promise(resolve=>lines.once('line',resolve)),closed.then(()=>{throw Error(diagnostics||'parent-exited-before-ready');})]);
  helperPid=Number(first);assert.ok(Number.isInteger(helperPid)&&helperPid>0);parent.kill();await closed;
  const alive=()=>{try{process.kill(helperPid,0);return true;}catch{return false;}};
  for(let i=0;i<40&&alive();i++)await delay(100);
  assert.equal(alive(),false,'helper must exit after parent pipe EOF');helperPid=undefined;lines.close();
});
