import test from 'node:test';
import assert from 'node:assert/strict';
import {summarizeWorkerProgress,WORKER_PROGRESS_TOOLS} from '../src/runtime/delegation/worker-progress.ts';
const step=(cursor,index,type,state,tool,duration,observedAt=cursor)=>({cursor,observedAt,event:{event:'step_update',step_update:{step_index:index,step_type:type,state,tool_name:tool,duration_seconds:duration,tool_info:{parameters:{token:'secret'},error:{message:'private'}}}}});
test('actual step_update progress deduplicates completion, retains failed reads and reported durations',()=>{
 const events=[step(1,2,'tool','RUNNING','view_file'),step(2,2,'tool','ERROR','view_file'),step(3,4,'tool','DONE','write_to_file'),
  step(4,5,'agent_response','DONE',undefined,4.5),step(5,5,'agent_response','DONE',undefined,4.5),step(6,7,'tool','ACTIVE','grep_search')];
 const r=summarizeWorkerProgress(events.reverse(),10);assert.deepEqual(r.toolSteps,{completed:1,failed:1,running:1});
 assert.equal(r.completedEdits,1);assert.equal(r.reportedResponseSeconds,4.5);assert.equal(r.quietMs,4);assert.equal(r.lastStep.index,7);
 assert.ok(!JSON.stringify(r).includes('secret'));assert.ok(!JSON.stringify(r).includes('private'));
});
test('no telemetry is unknown; legacy events do not invent completed tools and timestamp zero is valid',()=>{
 assert.equal(summarizeWorkerProgress([],10).quietMs,null);
 const r=summarizeWorkerProgress([{cursor:1,observedAt:0,event:{event:'tool',name:'view_file'}},{cursor:2,event:{event:'step_update',step_update:null}}],10);
 assert.equal(r.lastObservedAt,0);assert.equal(r.quietMs,10);assert.equal(r.lastStep.state,'observed');assert.equal(r.toolSteps.completed,0);
 assert.equal(summarizeWorkerProgress([{cursor:1,observedAt:20,event:{event:'ack'}}],10).quietMs,0);
});
test('malformed updates are ignored, unknown tools are omitted and latest state replaces earlier error',()=>{
 const r=summarizeWorkerProgress([step(1,0,'tool','ERROR','view_file'),step(2,0,'tool','DONE','view_file'),
  step(3,1,'tool','DONE','private-command'),step(4,-1,'tool','DONE','view_file'),{cursor:5,event:{event:'step_update',step_update:[]}}],9);
 assert.deepEqual(r.toolSteps,{completed:2,failed:0,running:0});assert.equal(r.lastStep.index,1);assert.equal(r.lastStep.tool,undefined);
});
test('the progress allowlist includes web tools and matches the summary',()=>{
 for(const tool of ['web_search','web_fetch'])assert.ok(WORKER_PROGRESS_TOOLS.has(tool));
 for(const tool of WORKER_PROGRESS_TOOLS){
  assert.equal(summarizeWorkerProgress([step(1,0,'tool','DONE',tool)],2).lastStep.tool,tool);
  assert.equal(summarizeWorkerProgress([{cursor:1,event:{event:'tool',name:tool}}],2).lastStep.tool,tool);
 }
});
