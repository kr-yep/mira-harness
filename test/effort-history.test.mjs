import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {SubscriptionWorker,familyEffort,effortOutcome} from '../src/runtime/delegation/subscription-worker.ts';
import {CheckedSession} from '../src/runtime/main/checked-session.ts';

// Known answers: hand-written ids and loop records where the right label is obvious.
test('model ids group by family and effort, across versions and vendors',()=>{
  assert.equal(familyEffort('openai-codex/gpt-6.2-sol:high'),'sol high');
  assert.equal(familyEffort('openai-codex/gpt-6.1-sol:high'),'sol high');
  assert.equal(familyEffort('claude-opus-5-5:xhigh'),'opus xhigh');
  assert.equal(familyEffort('claude-haiku-4-5-20251001'),'haiku default');
  assert.equal(familyEffort('gemini-4-neon-low'),'neon low');
  assert.equal(familyEffort('gemini-3.8-flash-medium'),'flash medium');
  assert.equal(familyEffort('gemini-pro-orchestrator-neon'),'pro-orchestrator-neon default');
  // Through OpenRouter a model learns under its own name, shared with the same model on a subscription.
  assert.equal(familyEffort('openrouter/anthropic/claude-opus-5.5:high'),'opus high');
  assert.equal(familyEffort('openrouter/deepseek/deepseek-v4-pro:high'),'deepseek-v4-pro high');
});

test('each attempt gets one outcome; unsent and quota-stopped attempts teach nothing',()=>{
  const r=loop=>JSON.stringify({state:'completed',loop});
  assert.equal(effortOutcome('completed',r({repairs:0,stoppedBy:'passed',review:'approved'})),'firstTry');
  assert.equal(effortOutcome('completed',r({repairs:2,stoppedBy:'passed'})),'afterRepair');
  assert.equal(effortOutcome('completed',r({repairs:0,stoppedBy:'no-checks',review:'approved'})),'firstTry');
  assert.equal(effortOutcome('completed',r({repairs:3,stoppedBy:'repair-cap',review:'changes-requested'})),'notPassed');
  assert.equal(effortOutcome('completed',r({repairs:0,stoppedBy:'no-checks'})),'unchecked');
  assert.equal(effortOutcome('completed',r({repairs:1,stoppedBy:'review-deadline'})),'unchecked','a slow reviewer is not held against the worker');
  assert.equal(effortOutcome('completed',r({repairs:1,stoppedBy:'deadline'})),'notPassed');
  assert.equal(effortOutcome('completed',JSON.stringify({state:'completed'})),'unchecked','an older record without a loop is never a pass');
  assert.equal(effortOutcome('unconfirmed'),'failed');
  assert.equal(effortOutcome('not-started'),undefined);
  assert.equal(effortOutcome('quota-exhausted'),undefined);
});

test('the history counts recent attempts per family and effort, newest first, with a median time',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE agy_attempts(id TEXT,model TEXT,state TEXT,result TEXT);CREATE TABLE worker_metadata(id TEXT,value TEXT)');
  const add=(id,model,state,loop,seconds)=>{
    db.prepare('INSERT INTO agy_attempts VALUES (?,?,?,?)').run(id,model,state,JSON.stringify({state,...(loop?{loop}:{})}));
    db.prepare('INSERT INTO worker_metadata VALUES (?,?)').run(id,JSON.stringify({startedAt:0,finishedAt:seconds*1000}));
  };
  add('piagent-1','openai-codex/gpt-6.1-sol:medium','completed',{repairs:1,stoppedBy:'passed'},100);
  add('piagent-2','openai-codex/gpt-6.2-sol:medium','completed',{repairs:0,stoppedBy:'passed'},60);
  add('piagent-3','openai-codex/gpt-6.2-sol:medium','completed',{repairs:0,stoppedBy:'passed'},80);
  add('piagent-4','openai-codex/gpt-6.2-sol:high','unconfirmed',undefined,10);
  add('piagent-5','openai-codex/gpt-6.2-sol:high','not-started',undefined,0);
  add('agy-1','gemini-4-neon-low','completed',undefined,5);
  const h=SubscriptionWorker.prototype.effortHistory.call({db},'piagent-');
  assert.deepEqual(h,{'sol medium':{tries:3,firstTry:2,afterRepair:1,medianSeconds:80},'sol high':{tries:1,failed:1}});
  const recent=SubscriptionWorker.prototype.effortHistory.call({db},'piagent-',2);
  assert.deepEqual(recent['sol medium'],{tries:2,firstTry:2,medianSeconds:60},'only the newest attempts count');
});

test('the checked loop stores repairs, stop reason and review verdict with the result',async()=>{
  let turns=0;
  const inner={available:true,busy:false,localExecution:()=>undefined,onEvent(){},onFault(){},close:async()=>({state:'stopped'}),
    async turn(){turns++;return {state:'completed',response:'r'+turns,numTurns:turns,conversationId:'c',wallMs:1,stdout:'',stderr:'',exitCode:null};}};
  const verdicts=['changes-requested','approved'];
  const s=new CheckedSession(inner,{cwd:'C:/c',checks:[],maxRepairs:3,
    review:async()=>{const state=verdicts.shift();return {state,feedback:state==='approved'?'':'fix x'};}});
  const r=await s.turn({prompt:'task',timeoutMs:60000});
  assert.deepEqual(r.loop,{repairs:1,stoppedBy:'no-checks',review:'approved'});
  assert.equal(effortOutcome(r.state,JSON.stringify(r)),'afterRepair');
});

test('time running out before the re-review is stored as a review deadline, not as the worker failing',async()=>{
  let t=0,turns=0;
  const inner={available:true,busy:false,localExecution:()=>undefined,onEvent(){},onFault(){},close:async()=>({state:'stopped'}),
    async turn(){turns++;if(turns===2)t=60000;return {state:'completed',response:'r'+turns,numTurns:turns,conversationId:'c',wallMs:1,stdout:'',stderr:'',exitCode:null};}};
  const s=new CheckedSession(inner,{cwd:'C:/c',checks:[],maxRepairs:3,now:()=>t,
    review:async()=>({state:'changes-requested',feedback:'fix x'})});
  const r=await s.turn({prompt:'task',timeoutMs:60000});
  t=0;
  assert.equal(r.loop.stoppedBy,'review-deadline');
  assert.equal(effortOutcome(r.state,JSON.stringify(r)),'unchecked');
  assert.match(r.response,/time ran out/,'Main still reads the usual plain line');
});
