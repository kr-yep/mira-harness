import test from 'node:test';
import assert from 'node:assert/strict';
import {localWorkerTools} from '../src/runtime/delegation/local-worker-tools.ts';

function collector(states){
  const binding={workId:'rt:conversation',revision:1},waits=[];
  const worker={
    async collect(id,b,wait,signal){
      assert.equal(id,'worker');assert.deepEqual(b,binding);signal?.throwIfAborted();waits.push(wait);
      const next=states.shift();if(next instanceof Error)throw next;
      return {requestId:id,binding,...next};
    },timing(){return {timeoutMs:600000};},resources(){return {maximumTimeoutMs:600000};}
  };
  const tool=localWorkerTools({runtimeId:'rt',authority:{current:id=>{assert.equal(id,binding.workId);return binding;}},
    worker,subPolicy:'read-only'}).tools.find(t=>t.name==='collect_local');
  return {waits,run:(args={},signal)=>tool.execute({requestId:'worker',...args},{conversationId:'conversation'},
    {abortSignal:signal}).then(r=>JSON.parse(r.output[0].text))};
}
test('one default collect spans owned progress intervals and returns the known terminal result',async()=>{
  const f=collector([{state:'running',ownedHere:true},{state:'running',ownedHere:true},
    {state:'failed',ownedHere:false,result:{reason:'local-worker-output-truncated',usage:{input:47,output:16,totalTokens:63}}}]);
  const result=await f.run();assert.deepEqual(f.waits,[30000,30000,30000]);
  assert.equal(result.state,'failed');assert.equal(result.reason,'local-worker-output-truncated');
  assert.deepEqual(result.cumulativeUsage,{input:47,output:16,totalTokens:63});
});
test('explicit waits remain single bounded observations',async()=>{
  for(const waitMs of [0,100,30000]){
    const f=collector([{state:'running',ownedHere:true}]);assert.equal((await f.run({waitMs})).state,'running');
    assert.deepEqual(f.waits,[waitMs]);
  }
});
test('foreign/orphaned and uncertain work returns for host inspection without a wait loop',async()=>{
  for(const item of [{state:'running',ownedHere:false,needsHostInspection:true},
    {state:'unconfirmed',ownedHere:false},{state:'running',ownedHere:true,needsHostInspection:true}]){
    const f=collector([item]);assert.equal((await f.run()).state,item.state);assert.deepEqual(f.waits,[30000]);
  }
});
test('abort and stale binding propagate instead of polling or retrying inference',async()=>{
  const controller=new AbortController();controller.abort();const f=collector([]);
  await assert.rejects(f.run({},controller.signal),/abort/i);assert.deepEqual(f.waits,[]);
  const stale=collector([{state:'running',ownedHere:true},Error('stale-work-binding')]);
  await assert.rejects(stale.run(),/stale-work-binding/);assert.deepEqual(stale.waits,[30000,30000]);
});
