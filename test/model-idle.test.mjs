import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {idleWait,IdleModelRelease} from '../src/runtime/host/model-idle.ts';

const MIN=60_000;
const control=()=>{const calls=[];return {calls,start:async()=>{calls.push('start');},stop:async()=>{calls.push('stop');}};};
const until=async(check)=>{for(let i=0;i<400&&!check();i++)await new Promise(r=>setTimeout(r,5));assert.ok(check());};

test('idle wait follows the owner\'s own gaps inside the floor and the 30-minute ceiling',()=>{
  assert.equal(idleWait([]),15*MIN);
  assert.equal(idleWait([1,2,3,4].map(m=>m*MIN)),15*MIN);
  assert.equal(idleWait([1,1,1,1,1,1].map(m=>m*MIN)),5*MIN);
  assert.equal(idleWait([4,6,8,10,12,14].map(m=>m*MIN)),18*MIN);
  assert.equal(idleWait([20,25,30,40,50,60].map(m=>m*MIN)),30*MIN);
  // A gap of a day is a separate sitting, not a long pause inside one.
  assert.equal(idleWait([1,1,1,1,24*60].map(m=>m*MIN)),15*MIN);
});

test('release stops only an idle model, and the next message starts it before the work runs',async()=>{
  const c=control();let busy=false,now=0;const states=[];
  const idle=new IdleModelRelease(c,{busy:()=>busy,now:()=>now,onState:s=>states.push(s),waitMs:()=>5});
  await idle.activity();
  await until(()=>c.calls.includes('stop'));
  assert.equal(idle.state,'stopped');
  busy=true;now=MIN;
  await idle.activity();
  assert.deepEqual(c.calls,['stop','start']);
  assert.deepEqual(states,['stopping','stopped','starting','running']);
  await new Promise(r=>setTimeout(r,30));
  assert.deepEqual(c.calls,['stop','start'],'a busy service keeps the model');
  idle.close();
});

test('a failed start is reported and the next message tries again',async()=>{
  let fail=true;const calls=[];
  const idle=new IdleModelRelease({start:async()=>{calls.push('start');if(fail)throw Error('boom');},stop:async()=>{calls.push('stop');}},
    {busy:()=>false,waitMs:()=>5});
  await idle.activity();await until(()=>idle.state==='stopped');
  await assert.rejects(idle.activity(),/boom/);assert.equal(idle.state,'failed');
  fail=false;await idle.activity();assert.equal(idle.state,'running');
  idle.close();
});

test('gaps survive a host restart through the state file, and a damaged file only loses history',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-idle-')),file=join(dir,'idle.json');let now=0;
  const first=new IdleModelRelease(control(),{busy:()=>true,stateFile:file,now:()=>now});
  for(let i=0;i<6;i++){now+=2*MIN;await first.activity();}
  first.close();
  assert.equal(JSON.parse(readFileSync(file,'utf8')).gaps.length,5);
  const second=new IdleModelRelease(control(),{busy:()=>true,stateFile:file,now:()=>now});
  assert.equal(second.wait(),5*MIN);second.close();
  writeFileSync(file,'{not json');
  const third=new IdleModelRelease(control(),{busy:()=>true,stateFile:file});
  assert.equal(third.wait(),15*MIN);third.close();
});

test('a model another launcher owns is left running',async()=>{
  const calls=[];
  const idle=new IdleModelRelease({start:async()=>{calls.push('start');},stop:async()=>{calls.push('stop');return false;}},{busy:()=>false,waitMs:()=>5});
  await until(()=>calls.length===1);await new Promise(r=>setTimeout(r,30));
  assert.equal(idle.state,'running');assert.deepEqual(calls,['stop'],'no retry loop until the owner writes again');
  // Each message checks it through start (it may have been stopped by its launcher meanwhile).
  await idle.activity();assert.deepEqual(calls,['stop','start']);assert.equal(idle.state,'running');idle.close();
});

test('an optional step before release never keeps the GPU when it fails',async()=>{
  const c=control();
  const idle=new IdleModelRelease(c,{busy:()=>false,waitMs:()=>5,beforeRelease:async()=>{throw Error('reflection failed');}});
  await idle.activity();await until(()=>idle.state==='stopped');
  assert.deepEqual(c.calls,['stop']);idle.close();
});

test('a failed stop is retried after the wait, at most three times, and a message still starts the model',async()=>{
  let fails=2,stops=0;const calls=[];
  const c={start:async()=>{calls.push('start');},stop:async()=>{stops++;calls.push('stop');if(fails-->0)throw Error('wsl-busy');}};
  const idle=new IdleModelRelease(c,{busy:()=>false,waitMs:()=>5});
  await until(()=>idle.state==='stopped');
  assert.equal(stops,3);
  const stuck={start:async()=>{},stop:async()=>{stops++;throw Error('down');}};stops=0;
  const never=new IdleModelRelease(stuck,{busy:()=>false,waitMs:()=>5});
  await until(()=>stops>=3);await new Promise(r=>setTimeout(r,60));
  assert.equal(stops,3);assert.equal(never.state,'failed');
  await never.activity();assert.equal(never.state,'running');
  idle.close();never.close();
});

test('after another launcher kept its model, a message uses it while it answers and wakes it only when it does not',async()=>{
  const calls=[];let up=true;
  const c={start:async()=>{calls.push('start');up=true;},stop:async()=>{calls.push('stop');return false;},
    ready:async()=>{calls.push('ready');if(!up)throw Error('qwen-not-ready');}};
  // A short first wait so the declined stop happens, then a long one so no second release interferes.
  let wait=5;const states=[];const watch=new IdleModelRelease(c,{busy:()=>false,waitMs:()=>wait,onState:s=>states.push(s)});
  await until(()=>calls.includes('stop'));wait=60_000;
  assert.equal(watch.state,'running');
  calls.length=0;states.length=0;
  // Still answering: a readiness check only, no start (no lease) and no 「正在叫醒」 (final review 2026-11-29).
  await watch.activity();
  assert.deepEqual(calls,['ready']);assert.ok(!states.includes('starting'));
  // The other launcher stopped it: a real wake.
  up=false;calls.length=0;await watch.activity();
  assert.deepEqual(calls,['ready','start']);assert.ok(states.includes('starting'));assert.equal(watch.state,'running');
  watch.close();
});
