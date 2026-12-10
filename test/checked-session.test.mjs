import test from 'node:test';
import assert from 'node:assert/strict';
import {CheckedSession,failureSignature,loopLine} from '../src/runtime/main/checked-session.ts';
// Main sees one plain line; the loop itself stays readable on the session for these tests.
const latest={};
class Tracked extends CheckedSession{constructor(...args){super(...args);latest.session=this;}}

function inner(responses){
  const prompts=[];let turns=0;
  return {prompts,available:true,busy:false,localExecution:()=>undefined,onEvent(){},onFault(){},close:async()=>({state:'stopped'}),
    async turn(input){prompts.push(input.prompt);const next=responses.shift()??'ok';
      if(next==='fail')return {state:'unconfirmed',reason:'stalled',wallMs:1,stdout:'',stderr:'',exitCode:null};
      turns++;return {state:'completed',response:next,numTurns:turns,conversationId:'c',usage:{total_tokens:turns},wallMs:1,stdout:'',stderr:'',exitCode:null};}};
}
const checks=[{id:'frozen-check',description:'d',executable:'C:/x.exe',args:[],timeoutMs:1000}];
const scripted=outcomes=>{const calls=[];return {calls,run:async(p,cwd)=>{calls.push(cwd);const o=outcomes.shift()??{state:'passed',out:''};
  return {state:o.state,exitCode:o.state==='passed'?0:1,stdout:o.out??'',stderr:'',wallMs:5};}};};
const receipt=()=>latest.session.lastLoop;

test('the child repairs from check output until checks pass, in its own loop',async()=>{
  const child=inner(['draft','fixed']);const c=scripted([{state:'failed',out:'AssertionError: alias accepted'},{state:'passed'}]);
  const events=[];const s=new Tracked(child,{cwd:'C:/cand',checks,maxRepairs:3,runCheck:c.run});s.onEvent(e=>events.push(e.state));
  const r=await s.turn({prompt:'task',timeoutMs:60000});
  assert.equal(r.state,'completed');const loop=receipt(r);
  assert.equal(loop.stoppedBy,'passed');assert.equal(loop.repairs,1);assert.equal(loop.rounds,2);
  assert.match(child.prompts[1],/alias accepted/);assert.deepEqual(c.calls,['C:/cand','C:/cand']);
  assert.deepEqual(events,['drafting','checking','repairing','checking','returning']);
});

test('an unchanged failure stops the loop early; a moving failure stops at the hard cap',async()=>{
  const same={state:'failed',out:'Error at line 12 (took 340 ms)'};const sameish={state:'failed',out:'Error at line 12 (took 512 ms)'};
  const s=new Tracked(inner([]),{cwd:'C:/c',checks,maxRepairs:5,runCheck:scripted([same,sameish]).run});
  const loop=receipt(await s.turn({prompt:'t',timeoutMs:60000}));
  assert.equal(loop.stoppedBy,'no-progress');assert.equal(loop.repairs,1);
  const moving=Array.from({length:10},(_,i)=>({state:'failed',out:'missing case '+'abcdefghij'[i]}));
  const s2=new Tracked(inner([]),{cwd:'C:/c',checks,maxRepairs:2,runCheck:scripted(moving).run});
  const loop2=receipt(await s2.turn({prompt:'t',timeoutMs:60000}));
  assert.equal(loop2.stoppedBy,'repair-cap');assert.equal(loop2.repairs,2);assert.equal(loop2.rounds,3);
});

test('a definitely unsent repair retains the already completed draft and counted usage',async()=>{
  const child=inner(['completed draft']),draft=child.turn;let turns=0;
  child.turn=async input=>++turns===1?draft(input):{state:'not-started',reason:'source-withdrawn-before-send',wallMs:0,stdout:'',stderr:'',exitCode:null};
  const s=new Tracked(child,{cwd:'C:/candidate',checks,maxRepairs:2,runCheck:scripted([{state:'failed',out:'needs repair'}]).run});
  const result=await s.turn({prompt:'task',timeoutMs:60000});
  assert.equal(result.state,'completed','a later unsent repair cannot erase a sent, completed draft');
  assert.equal(result.usage.total_tokens,1);assert.equal(result.numTurns,1);
  assert.match(result.response,/completed draft/);assert.equal(receipt(result).stoppedBy,'repair-not-sent');
  assert.equal(receipt(result).checks[0].state,'failed');assert.equal(turns,2);
  assert.equal(receipt(result).repairs,0,'a rejected send is not an executed repair');
});

test('a failed child turn is returned as is, without checks or a receipt',async()=>{
  const c=scripted([]);const s=new Tracked(inner(['fail']),{cwd:'C:/c',checks,maxRepairs:2,runCheck:c.run});
  const r=await s.turn({prompt:'t',timeoutMs:60000});assert.equal(r.state,'unconfirmed');assert.equal(c.calls.length,0);
  const c2=scripted([{state:'failed',out:'x'}]);const s2=new Tracked(inner(['draft','fail']),{cwd:'C:/c',checks,maxRepairs:2,runCheck:c2.run});
  const r2=await s2.turn({prompt:'t',timeoutMs:60000});assert.equal(r2.state,'unconfirmed');assert.equal(r2.reason,'stalled');
  assert.equal(receipt(r2).stoppedBy,'repair-unconfirmed');
  assert.equal(receipt(r2).checks[0].state,'failed');assert.equal(receipt(r2).repairs,1);
});

test('the reviewer runs only after checks pass; a review-driven repair is re-checked and reviewed again',async()=>{
  const reviews=[];const child=inner(['draft','addressed']);const verdicts=['changes-requested','approved'];
  const s=new Tracked(child,{cwd:'C:/c',checks,maxRepairs:2,runCheck:scripted([{state:'passed'},{state:'passed'}]).run,
    review:async ctx=>{reviews.push({checks:ctx.checks.map(c=>c.state),response:ctx.response});
      return {state:verdicts.shift(),route:'claude-review',model:'claude-opus-5-5',feedback:'handle empty model id'};}});
  const r=await s.turn({prompt:'t',timeoutMs:60000});const loop=receipt(r);
  assert.equal(reviews.length,2,'the repaired candidate is reviewed again');assert.match(child.prompts[1],/empty model id/);
  assert.equal(reviews[1].response,'addressed','the second review sees the repaired reply');
  assert.equal(loop.review.state,'approved','the receipt carries the verdict on the returned candidate');
  assert.equal(loop.reviewHistory[0].state,'changes-requested');assert.equal(loop.stoppedBy,'passed');assert.equal(loop.rounds,2);
  let reviewed=false;const s2=new Tracked(inner([]),{cwd:'C:/c',checks,maxRepairs:0,runCheck:scripted([{state:'failed',out:'x'}]).run,
    review:async()=>{reviewed=true;return {state:'approved'};}});
  await s2.turn({prompt:'t',timeoutMs:60000});assert.equal(reviewed,false,'no review of a failing candidate');
});

test('a dynamic request skips configured checks but still masks and reviews its repair turns',async()=>{
  const child=inner(['draft','fixed']),events=[];
  const session=new Tracked(child,{cwd:'C:/candidate',checks,maxRepairs:1,
    skipChecks:id=>id==='project',runCheck:()=>assert.fail('workspace check ran'),
    afterChild:id=>events.push(['after',id]),beforeChild:id=>events.push(['before',id]),
    followUp:(id,prompt)=>{assert.equal(id,'project');return prompt.replace('private detail','[masked]');},
    review:async ctx=>{
      assert.deepEqual(ctx.checks,[]);
      return ctx.response==='draft'?{state:'changes-requested',feedback:'remove private detail'}:{state:'approved'};
    }});
  const result=await session.turn({requestId:'project',prompt:'task',timeoutMs:60000});
  assert.match(result.response,/Checks: none configured\. Review: approved/);
  assert.match(child.prompts[1],/\[masked\]/);
  assert.deepEqual(events,[['after','project'],['before','project'],['after','project']]);
});

test('reviews stop at the repair cap and never report a stale verdict for an unreviewed change',async()=>{
  let n=0;const s=new Tracked(inner(['draft','r1','r2']),{cwd:'C:/c',checks,maxRepairs:2,
    runCheck:scripted([{state:'passed'},{state:'passed'},{state:'passed'}]).run,
    review:async()=>{n++;return {state:'changes-requested',feedback:'still wrong '+n};}});
  const loop=receipt(await s.turn({prompt:'t',timeoutMs:60000}));
  assert.equal(n,3,'at most maxRepairs+1 reviews');assert.equal(loop.repairs,2);
  assert.equal(loop.review.state,'changes-requested');assert.equal(loop.review.feedback,'still wrong 3','verdict is on the returned candidate');
  assert.equal(loop.reviewHistory.length,2);
  assert.equal(loop.stoppedBy,'repair-cap','passing checks do not imply a rejected review passed');
  // The review-driven repair breaks the check and the next repair does not change the failure: no current review.
  const s2=new Tracked(inner(['draft','r1','r2']),{cwd:'C:/c',checks,maxRepairs:3,
    runCheck:scripted([{state:'passed'},{state:'failed',out:'boom'},{state:'failed',out:'boom'}]).run,
    review:async()=>({state:'changes-requested',feedback:'rename'})});
  const loop2=receipt(await s2.turn({prompt:'t',timeoutMs:60000}));
  assert.equal(loop2.stoppedBy,'no-progress');assert.equal(loop2.review,undefined,'old verdict is not presented as current');
  assert.equal(loop2.reviewHistory[0].state,'changes-requested');
});

test('failure signature ignores numbers, hashes and absolute paths but not the failing text',()=>{
  const r=(out)=>[{id:'a',state:'failed',exitCode:1,wallMs:1,stdoutTail:out,stderrTail:''}];
  assert.equal(failureSignature(r('fail at C:\\x\\y.ts:10 abcdef0123456789abcd')),failureSignature(r('fail at C:\\z\\q.ts:99 0123456789abcdef0123')));
  assert.notEqual(failureSignature(r('expected alias rejected')),failureSignature(r('expected default opus')));
});

test('review and repair retain tail constraints, reports and feedback beyond the old truncation points',async()=>{
  const task='context '.repeat(5000)+'FINAL CORRECTION: keep the old API';
  const response='report '.repeat(3000)+'UNRESOLVED: compatibility';
  const feedback='detail '.repeat(1500)+'FINAL DEFECT: preserve exports';
  const child=inner([response,'fixed']);let calls=0;
  const s=new Tracked(child,{cwd:'C:/c',checks,maxRepairs:1,runCheck:scripted([]).run,
    review:async ctx=>{assert.equal(ctx.task,task);if(calls++===0){assert.equal(ctx.response,response);return {state:'changes-requested',feedback};}
      return {state:'approved'};}});
  const loop=receipt(await s.turn({prompt:task,timeoutMs:60000}));
  assert.ok(child.prompts[1].endsWith(feedback));assert.equal(loop.review.state,'approved');
});

test('oversize repair feedback stops explicitly without sending a truncated instruction',async()=>{
  const child=inner(['draft']);const s=new Tracked(child,{cwd:'C:/c',checks,maxRepairs:1,runCheck:scripted([]).run,
    review:async()=>({state:'changes-requested',feedback:'界'.repeat(90000)})});
  const loop=receipt(await s.turn({prompt:'task',timeoutMs:60000}));
  assert.equal(loop.stoppedBy,'repair-input-too-large');assert.equal(child.prompts.length,1);
  assert.equal(loop.review.state,'changes-requested','unsent repair leaves the reviewed candidate unchanged');
  assert.equal(loop.reviewHistory,undefined);assert.equal(loop.repairs,0);
});

test('an unsent review repair preserves its verdict; an uncertain repair preserves history without a stale verdict',async()=>{
  for(const state of ['not-started','unconfirmed']){
    const child=inner(['draft']),turn=child.turn;let calls=0;
    child.turn=async input=>++calls===1?turn(input):{state,reason:'send-blocked',wallMs:0,stdout:'',stderr:'',exitCode:null};
    const s=new Tracked(child,{cwd:'C:/candidate',checks,maxRepairs:1,runCheck:scripted([]).run,
      review:async()=>({state:'changes-requested',feedback:'correct the output'})});
    const result=await s.turn({prompt:'task',timeoutMs:60000}),loop=receipt(result);
    assert.equal(result.state,state==='not-started'?'completed':'unconfirmed');
    assert.equal(loop.stoppedBy,state==='not-started'?'repair-not-sent':'repair-unconfirmed');
    assert.equal(loop.repairs,state==='not-started'?0:1);
    const line=result.response.split('\n').pop();
    if(state==='not-started')assert.match(line,/^Checks: passed\. Review: changes requested by the reviewer - correct the output\.$/);
    else assert.match(line,/^Checks: not verified \(the repair request has an unknown outcome and must not be resent\) after 1 repair \(1 round\)\. Review: not run/);
    if(state==='not-started'){assert.equal(loop.review.state,'changes-requested');assert.equal(result.usage.total_tokens,1);}
    else{assert.equal(loop.review,undefined);assert.equal(loop.reviewHistory[0].state,'changes-requested');}
  }
});

test('draft, checks and review share the same deadline instead of each starting a fresh budget',async()=>{
  let clock=0,reviews=0;const limits=[],child=inner(['draft']);
  const turn=child.turn;child.turn=async input=>{const result=await turn(input);clock=900;return result;};
  const s=new Tracked(child,{cwd:'C:/c',checks:[...checks,{...checks[0],id:'second'}],maxRepairs:1,now:()=>clock,
    runCheck:async profile=>{limits.push(profile.timeoutMs);clock+=100;return {state:'passed',exitCode:0,stdout:'',stderr:'',wallMs:100};},
    review:async()=>{reviews++;return {state:'approved'};}});
  const result=await s.turn({prompt:'task',timeoutMs:1000}),loop=receipt(result);
  // One of two configured checks ran before time ran out: Main must not be told the checks passed.
  assert.equal(result.response.split('\n').pop(),'Checks: not verified (time ran out). Review: not run (time ran out).');
  assert.deepEqual(limits,[100]);assert.equal(loop.stoppedBy,'deadline');assert.equal(reviews,0);assert.equal(child.prompts.length,1);
});

// Review fix 2026-11-26 (P4): privacy mode restores the candidate after each completed child turn, before checks and
// review see it, and masks it again before each repair turn.
test('privacy hooks run after each completed child turn before checks, and before each repair turn',async()=>{
  const order=[];const child=inner(['draft','fixed']),turn=child.turn;child.turn=async input=>{order.push('child');return turn(input);};
  const c=scripted([{state:'failed',out:'needs repair'},{state:'passed'}]),run=c.run;
  const s=new Tracked(child,{cwd:'C:/cand',checks,maxRepairs:2,runCheck:async(...a)=>{order.push('check');return run(...a);},
    afterChild:id=>order.push('restore:'+id),beforeChild:id=>order.push('mask:'+id)});
  const r=await s.turn({prompt:'task',timeoutMs:60000,requestId:'req-1'});
  assert.equal(r.state,'completed');
  assert.deepEqual(order,['child','restore:req-1','check','mask:req-1','child','restore:req-1','check']);
  const failed=[];const s2=new Tracked(inner(['fail']),{cwd:'C:/cand',checks,maxRepairs:1,runCheck:scripted([]).run,afterChild:()=>failed.push('restore')});
  assert.equal((await s2.turn({prompt:'t',timeoutMs:60000})).state,'unconfirmed');assert.deepEqual(failed,[],'a child that may still run is not restored here');
});

test('Main sees one plain line that never reads as a pass unless checks passed and a configured reviewer approved',async()=>{
  const line=(loop,configured=false)=>loopLine({rounds:1,repairs:0,checks:[],history:[],...loop},configured);
  const pass={id:'c',state:'passed',exitCode:0,wallMs:1,stdoutTail:'',stderrTail:''},fail={...pass,state:'failed',exitCode:1};
  assert.equal(line({stoppedBy:'no-checks'}),'Checks: none configured. Review: none configured.');
  assert.equal(line({stoppedBy:'passed',checks:[pass]}),'Checks: passed. Review: none configured.');
  assert.equal(line({stoppedBy:'passed',rounds:3,repairs:2,checks:[pass],review:{state:'approved',route:'claude-review',model:'opus'}},true),
    'Checks: passed after 2 repairs (3 rounds). Review: approved by opus via claude-review.');
  assert.match(line({stoppedBy:'repair-cap',repairs:2,rounds:3,checks:[fail]}),/^Checks: not passed \(c\); the repair limit was reached after 2 repairs/);
  assert.match(line({stoppedBy:'no-progress',checks:[fail]}),/not passed \(c\); a repair changed nothing/);
  assert.match(line({stoppedBy:'deadline',checks:[pass]},true),/Checks: not verified \(time ran out\)\. Review: not run \(time ran out\)\./);
  assert.match(loopLine({rounds:1,repairs:0,checks:[pass],history:[],stoppedBy:'deadline'},false,2),/^Checks: not verified/,'one of two configured checks is not a pass');
  assert.match(loopLine({rounds:1,repairs:0,checks:[pass],history:[],stoppedBy:'review-changes-requested',review:{state:'changes-requested'}},true,2),/^Checks: not passed/,'a partial run is never a pass');
  assert.match(line({stoppedBy:'review-changes-requested',checks:[pass],review:{state:'changes-requested',model:'m',route:'r',feedback:'rename x'}},true),
    /Review: changes requested by m via r - rename x\./);
  assert.match(line({stoppedBy:'review-unavailable',checks:[pass],review:{state:'unavailable',reason:'quota'}},true),/Review: unavailable \(quota\); this is not an approval\./);
  assert.match(line({stoppedBy:'repair-unconfirmed',checks:[fail]}),/unknown outcome and must not be resent/);
  assert.ok(!/passed\. Review: approved/.test(line({stoppedBy:'repair-cap',checks:[fail],review:{state:'approved'}},true)),'failed checks never read as a pass');
});

test('a same-vendor review keeps its label and names the vendor in the line Main sees',()=>{
  const base={rounds:1,repairs:0,checks:[{id:'c',state:'passed',exitCode:0,wallMs:1,stdoutTail:'',stderrTail:''}],history:[],stoppedBy:'passed'};
  assert.equal(loopLine({...base,review:{state:'approved',model:'gemini-4-neon-xhigh',reviewerFamily:'google',sameFamily:false}},true),
    'Checks: passed. Review: approved by gemini-4-neon-xhigh (google).');
  assert.equal(loopLine({...base,review:{state:'approved',model:'m',reviewerFamily:'openai',sameFamily:true}},true),
    'Checks: passed. Review: approved by m (openai) [同家審查].');
});

test('a follow-up turn is reviewed against the original task as well',async()=>{
  const child=inner(['first','second']);const c=scripted([{state:'passed'},{state:'passed'}]);const tasks=[];
  const s=new Tracked(child,{cwd:'C:/cand',checks,maxRepairs:1,runCheck:c.run,review:async ctx=>{tasks.push(ctx.task);return {state:'approved'};}});
  await s.turn({prompt:'write intro.md, under 100 characters',timeoutMs:60000});
  await s.turn({prompt:'fix the heading',timeoutMs:60000});
  assert.equal(tasks[0],'write intro.md, under 100 characters');
  assert.match(tasks[1],/original task ---\nwrite intro\.md, under 100 characters/);assert.match(tasks[1],/follow-up 1 ---\nfix the heading/);
});
