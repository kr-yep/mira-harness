import test from 'node:test';
import assert from 'node:assert/strict';
import {RuntimeScope} from '../src/runtime/main/runtime-scope.ts';

test('runtime scope releases session, then resources, then core, newest first in each stage',async()=>{
  const scope=new RuntimeScope(),order=[];
  const add=(stage,label)=>scope.onDispose(stage,label,()=>{order.push(label);});
  add('core','authority');add('core','journal');add('session','workers');
  add('resource','budget');add('resource','memory');add('resource','workspace');add('session','harness');
  await scope.dispose();
  assert.deepEqual(order,['harness','workers','workspace','memory','budget','journal','authority']);
});

test('runtime scope keeps releasing after a failure and rethrows the first error',async()=>{
  const scope=new RuntimeScope(),order=[];
  scope.onDispose('core','authority',()=>{order.push('authority');});
  scope.onDispose('resource','memory',()=>{order.push('memory');throw Error('memory-close-failed');});
  scope.onDispose('session','harness',async()=>{order.push('harness');throw Error('harness-close-failed');});
  await assert.rejects(scope.dispose(),/harness-close-failed/);
  assert.deepEqual(order,['harness','memory','authority']);
});

test('runtime scope dispose is idempotent and refuses late registration',async()=>{
  const scope=new RuntimeScope();let count=0;
  scope.onDispose('core','journal',()=>{count++;});
  const first=scope.dispose(),second=scope.dispose();
  assert.equal(first,second);await first;await scope.dispose();
  assert.equal(count,1);
  assert.throws(()=>scope.onDispose('core','late',()=>{}),/runtime-scope-disposed: late/);
});

test('runtime scope awaits async releases in order',async()=>{
  const scope=new RuntimeScope(),order=[];
  scope.onDispose('core','journal',()=>{order.push('journal');});
  scope.onDispose('session','harness',()=>new Promise(r=>setTimeout(()=>{order.push('harness');r();},20)));
  await scope.dispose();
  assert.deepEqual(order,['harness','journal']);
});
