import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeWorkUsage} from '../src/runtime/usage/work-usage.ts';

const pi=(id,extra={})=>({id,route:'pi',model:'gpt-6-sol',thinking:'high',role:'review',revision:1,state:'completed',
  usageMode:'incremental',usage:{input:10,output:4,cacheRead:2,cacheWrite:1,totalTokens:14},...extra});
const agy=(id,extra={})=>({id,route:'agy',model:'gemini-3.8-flash',revision:1,state:'completed',usageMode:'incremental',
  usage:{input_tokens:10,output_tokens:4,cache_read_tokens:2,thinking_tokens:3,total_tokens:14},...extra});

test('groups preserve provider semantics and never infer a cash cost from token usage',()=>{
 const result=summarizeWorkUsage([pi('pi-1'),agy('agy-1')]);
 assert.equal(result.requestCount,2);assert.equal(result.actualCostUsd.knownTotal,null);assert.equal(result.actualCostUsd.unknownRequests,2);
 const p=result.groups.find(group=>group.route==='pi'),g=result.groups.find(group=>group.route==='agy');
 assert.equal(p.tokenUsage.total.knownTotal,14);assert.equal(p.tokenUsage.reasoning.unknownRequests,1);
 assert.equal(p.tokenUsage.cacheWrite.knownTotal,1);assert.equal(g.tokenUsage.reasoning.knownTotal,3);
 assert.equal(result.requests.find(row=>row.id==='agy-1').metrics.find(m=>m.role==='reasoning').reportedField,'thinking_tokens');
});

test('identical replay records collapse; conflicting request IDs become wholly unknown',()=>{
 const original=pi('same',{actualCostUsd:.25,wallMs:20,startedAt:10,finishedAt:30});
 const repeated={...original,usage:{totalTokens:14,cacheWrite:1,cacheRead:2,output:4,input:10}};
 const result=summarizeWorkUsage([original,repeated,{...original,usage:{...original.usage,totalTokens:99}}]);
 assert.equal(result.requestCount,1);assert.equal(result.duplicateReplaysCollapsed,2);
 assert.deepEqual(result.conflictingRequestIds,['same']);
 const receipt=result.requests[0];assert.equal(receipt.state,'conflict');assert.ok(receipt.metrics.every(m=>m.delta===null));
 assert.equal(receipt.actualCostUsd,null);assert.equal(receipt.wallMs,null);
 assert.equal(result.tokenUsage.total.unknownRequests,1);assert.equal(result.actualCostUsd.knownTotal,null);
});

test('cumulative usage subtracts only a same-route/model/conversation parent snapshot',()=>{
 const first=agy('a',{usageMode:'cumulative',conversationId:'c',usage:{input_tokens:8,output_tokens:2,total_tokens:10}});
 const second=agy('b',{usageMode:'cumulative',parent:'a',conversationId:'c',usage:{input_tokens:13,output_tokens:5,total_tokens:18}});
 const result=summarizeWorkUsage([first,second]);
 const next=result.requests.find(row=>row.id==='b');
 assert.equal(next.metrics.find(m=>m.role==='input').delta,5);assert.equal(next.metrics.find(m=>m.role==='total').delta,8);
 assert.equal(result.tokenUsage.input.knownTotal,13);
});

test('cumulative parent snapshots require a nonempty matching conversation ID',()=>{
 const parent=agy('p',{usageMode:'cumulative',usage:{input_tokens:4,output_tokens:2,total_tokens:6}});
 const child=agy('c',{usageMode:'cumulative',parent:'p',usage:{input_tokens:7,output_tokens:3,total_tokens:10}});
 const result=summarizeWorkUsage([parent,child]);
 assert.ok(result.requests.find(row=>row.id==='c').metrics.every(metric=>metric.delta===null));
});

test('missing parent, incompatible parent and dropped counters stay unknown instead of zero',()=>{
 const root=agy('root',{usageMode:'cumulative',conversationId:'c'});
 const missing=agy('missing',{usageMode:'cumulative',parent:'absent',conversationId:'c'});
 const mismatch=agy('mismatch',{usageMode:'cumulative',parent:'root',conversationId:'c',model:'other'});
 const reset=agy('reset',{usageMode:'cumulative',parent:'root',conversationId:'c',usage:{input_tokens:9,output_tokens:4,total_tokens:13}});
 const result=summarizeWorkUsage([root,missing,mismatch,reset]);
 assert.equal(result.requests.find(row=>row.id==='root').metrics.find(m=>m.role==='input').delta,10);
 for(const id of ['missing','mismatch'])assert.ok(result.requests.find(row=>row.id===id).metrics.every(m=>m.delta===null));
 assert.equal(result.requests.find(row=>row.id==='reset').metrics.find(m=>m.role==='input').issue,'counter-decreased');
 assert.equal(result.tokenUsage.input.unknownRequests,3);assert.equal(result.tokenUsage.input.knownTotal,10);
});

test('failed receipts retain known partial usage while omitted fields remain unknown',()=>{
 const result=summarizeWorkUsage([pi('failed',{state:'unconfirmed',usage:{input:7,totalTokens:7}})]);
 assert.equal(result.requests[0].state,'unconfirmed');assert.equal(result.tokenUsage.input.knownTotal,7);
 assert.equal(result.tokenUsage.output.knownTotal,null);assert.equal(result.tokenUsage.output.unknownRequests,1);
});

test('parallel request elapsed time sums separately from the observed time window',()=>{
 const result=summarizeWorkUsage([
  pi('one',{startedAt:100,finishedAt:130,wallMs:30}),pi('two',{revision:2,startedAt:110,finishedAt:160,wallMs:50}),
  pi('missing-time',{startedAt:undefined,finishedAt:undefined,wallMs:undefined})
 ]);
 assert.equal(result.requestElapsedMs.knownTotal,80);assert.equal(result.requestElapsedMs.unknownRequests,1);
 assert.deepEqual(result.observedWindow.startedAt,{earliest:100,latest:110,knownRequests:2,unknownRequests:1});
 assert.deepEqual(result.observedWindow.finishedAt,{earliest:130,latest:160,knownRequests:2,unknownRequests:1});
 assert.equal(result.groups[0].requestCount,3);assert.equal(result.groups[0].thinking,'high');
});

test('missing wall time derives from valid endpoints; inverted and legacy intervals remain unknown',()=>{
 const result=summarizeWorkUsage([
  pi('main',{route:'main',startedAt:100,finishedAt:145}),
  pi('inverted',{startedAt:200,finishedAt:190,wallMs:25}),
  pi('legacy',{startedAt:undefined,finishedAt:undefined,wallMs:undefined})
 ]);
 assert.equal(result.requests.find(row=>row.id==='main').wallMs,45);
 assert.equal(result.requests.find(row=>row.id==='main').elapsedSource,'derived-from-interval');
 assert.equal(result.requests.find(row=>row.id==='inverted').wallMs,null);
 assert.ok(result.requests.find(row=>row.id==='inverted').issues.includes('inverted-interval'));
 assert.equal(result.requests.find(row=>row.id==='legacy').wallMs,null);
 assert.equal(result.requestElapsedMs.knownTotal,45);assert.equal(result.requestElapsedMs.unknownRequests,2);
});

test('invalid, negative and overflowing token, cost and elapsed values are unknown',()=>{
 const result=summarizeWorkUsage([pi('bad',{usage:{input:-1,output:1.5,totalTokens:Number.MAX_SAFE_INTEGER+1},
  actualCostUsd:Infinity,wallMs:Number.MAX_SAFE_INTEGER+1,startedAt:-1})]);
 assert.equal(result.tokenUsage.input.knownTotal,null);assert.equal(result.tokenUsage.output.knownTotal,null);
 assert.equal(result.tokenUsage.total.knownTotal,null);assert.equal(result.actualCostUsd.knownTotal,null);
 assert.equal(result.requestElapsedMs.knownTotal,null);assert.equal(result.requests[0].startedAt,null);
 assert.ok(result.requests[0].issues.includes('invalid-cost'));assert.ok(result.requests[0].issues.includes('invalid-wall-time'));
});

test('aggregate overflow is unknown even when each individual receipt is valid',()=>{
 const max=pi('max',{usage:{input:Number.MAX_SAFE_INTEGER,output:0,totalTokens:Number.MAX_SAFE_INTEGER}});
 const one=pi('one',{usage:{input:1,output:0,totalTokens:1}});
 const result=summarizeWorkUsage([max,one]);
 assert.equal(result.tokenUsage.input.knownTotal,null);assert.equal(result.tokenUsage.input.overflow,true);
 assert.equal(result.tokenUsage.input.unknownRequests,2);
});

test('currency is included only when a request has an explicit validated actual-cost receipt',()=>{
 const result=summarizeWorkUsage([pi('paid',{actualCostUsd:.0123}),pi('subscription')]);
 assert.equal(result.actualCostUsd.knownTotal,.0123);assert.equal(result.actualCostUsd.knownRequests,1);
 assert.equal(result.actualCostUsd.unknownRequests,1);
});
