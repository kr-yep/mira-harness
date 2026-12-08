import test from 'node:test';
import assert from 'node:assert/strict';
import {startDiscussion,critiqueDiscussion,finishDiscussion,anonymousView,seededOrder} from '../src/runtime/main/discussion.ts';

/** A participant that records every prompt it receives and answers from a script. */
function seat(family,model,reply){
  const prompts=[];
  return {prompts,d:{family,route:family+'-discuss',model,ask:async(prompt,key)=>{prompts.push({prompt,key});return reply(prompt,key);}}};
}
const say=text=>async()=>({state:'answered',text});

test('discussion: round 1 is independent and Main sees anonymized, shuffled answers',async()=>{
  const a=seat('anthropic','claude-fable-5-2',say('Claude says 42.\nCONCLUSION: 42')),
    o=seat('openai','gpt-6-astra',say('GPT says 41.\nCONCLUSION: 41')),
    g=seat('google','gemini-4-neon-xhigh',say('Gemini says 42.\nCONCLUSION: 42'));
  const record=await startDiscussion({id:'d1',seed:'seed-d1-0123456789abcdef',question:'What is 6 x 7?',reason:'test',participants:[a.d,o.d,g.d],now:1});
  for(const s of [a,o,g]){
    assert.equal(s.prompts.length,1);
    // Nobody sees another answer in round 1.
    for(const other of ['Claude says','GPT says','Gemini says'])assert.ok(!s.prompts[0].prompt.includes(other));
    assert.match(s.prompts[0].prompt,/What is 6 x 7\?/);
  }
  const view=anonymousView(record);
  assert.deepEqual(view.answers.map(x=>x.label),['A','B','C']);
  const text=JSON.stringify(view);
  for(const leak of ['anthropic','openai','google','claude-fable','gpt-6','gemini-4','-discuss'])assert.ok(!text.includes(leak),leak);
  // Labels follow the secret seed, not the configured order or the discussion id Main can see: over several seeds the
  // same seats get different labels, and the same seed always gives the same labels.
  assert.equal(new Set(record.labels1).size,3);
  const orders=new Set();
  for(let i=0;i<12;i++)orders.add((await startDiscussion({id:'d1',seed:'seed-'+i+'-0123456789abcdef',question:'What is 6 x 7?',reason:'test',participants:[a.d,o.d,g.d],now:1})).labels1.join(''));
  assert.ok(orders.size>1,'labels depend on the seed');
  const again=await startDiscussion({id:'d1',seed:'seed-d1-0123456789abcdef',question:'What is 6 x 7?',reason:'test',participants:[a.d,o.d,g.d],now:1});
  assert.deepEqual(again.labels1,record.labels1);
  await assert.rejects(startDiscussion({id:'d1',seed:'short',question:'q',reason:'r',participants:[a.d,o.d],now:1}),/discussion-seed-required/);
  // Participants are asked not to name themselves (answers may still do so; Main is told not to guess).
  assert.match(a.prompts[0].prompt,/do not name yourself, your company or your model/);
});

test('discussion: one critique round, only with named conflicts, peers anonymized and shuffled per participant',async()=>{
  const a=seat('anthropic','m-a',(p,key)=>({state:'answered',text:key.endsWith(':1:anthropic')?'A: 42':'A keeps 42.\nCONCLUSION: 42\nCHANGED: no'})),
    o=seat('openai','m-o',(p,key)=>({state:'answered',text:key.endsWith(':1:openai')?'O: 41':'O: the multiplication gives 42 (6*7=42).\nCONCLUSION: 42\nCHANGED: yes'})),
    g=seat('google','m-g',(p,key)=>({state:'answered',text:key.endsWith(':1:google')?'G: 42':'G keeps 42.\nCONCLUSION: 42\nCHANGED: no'}));
  const parts=[a.d,o.d,g.d];
  const r1=await startDiscussion({id:'d2',seed:'seed-d2-0123456789abcdef',question:'6 x 7?',reason:'test',participants:parts,now:1});
  await assert.rejects(critiqueDiscussion(r1,{conflicts:[],participants:parts}),/discussion-conflicts-required/);
  const r2=await critiqueDiscussion(r1,{conflicts:['42 or 41'],participants:parts});
  // Each participant got its own answer and the two others, never a vendor name, plus the conflict to settle.
  for(const [s,own,others] of [[a,'A: 42',['O: 41','G: 42']],[o,'O: 41',['A: 42','G: 42']],[g,'G: 42',['A: 42','O: 41']]]){
    const p=s.prompts[1].prompt;
    assert.ok(p.includes('Your earlier answer:\n'+own));
    for(const x of others)assert.ok(p.includes(x));
    assert.ok(p.includes('42 or 41'));
    assert.ok(!/anthropic|openai|google/.test(p));
    assert.match(p,/majority is not evidence/);
  }
  await assert.rejects(critiqueDiscussion(r2,{conflicts:['again'],participants:parts}),/critique-already-run/);
  const view=anonymousView(r2);
  assert.equal(view.round,2);assert.deepEqual(view.answers.map(x=>x.label),['P','Q','R']);
  assert.equal(view.answers.filter(x=>x.changed===true).length,1);
});

test('discussion: a missing vendor is counted, the rest go on; selection reveals seats only afterwards',async()=>{
  const a=seat('anthropic','m-a',say('A')),o=seat('openai','m-o',async()=>({state:'unavailable',reason:'quota-reserve-reached:week'})),
    g=seat('google','m-g',async()=>{throw Error('agy logged out');});
  const lone=await startDiscussion({id:'d3',seed:'seed-d3-0123456789abcdef',question:'q',reason:'r',participants:[a.d,o.d,g.d],now:1});
  const view=anonymousView(lone);
  assert.equal(view.answers.length,1);assert.equal(view.missing,2);
  // Fewer than two answers: no critique (Main answers in normal mode).
  await assert.rejects(critiqueDiscussion(lone,{conflicts:['x'],participants:[a.d]}),/needs-two-answers/);

  const two=await startDiscussion({id:'d4',seed:'seed-d4-0123456789abcdef',question:'q',reason:'r',participants:[a.d,seat('google','m-g',say('G')).d],now:1});
  assert.throws(()=>finishDiscussion(two,{label:'Z',reason:'x',now:2}),/label-unknown/);
  assert.throws(()=>finishDiscussion(two,{label:'A',reason:' ',now:2}),/reason-required/);
  const {record,reveal}=finishDiscussion(two,{label:'A',reason:'better evidence',now:2});
  assert.equal(record.selected.label,'A');assert.ok(['anthropic','google'].includes(reveal.selected.vendor));
  assert.equal(reveal.seats.length,2);
  assert.throws(()=>finishDiscussion(record,{label:'B',reason:'x',now:3}),/already-finished/);
});

test('discussion: a participant that fails the critique keeps its round-1 position, unchanged',async()=>{
  const a=seat('anthropic','m-a',(p,key)=>key.includes(':2:')?{state:'unavailable',reason:'timeout'}:{state:'answered',text:'A1'}),
    o=seat('openai','m-o',(p,key)=>({state:'answered',text:key.includes(':2:')?'O2\nCHANGED: no':'O1'}));
  const r1=await startDiscussion({id:'d5',seed:'seed-d5-0123456789abcdef',question:'q',reason:'r',participants:[a.d,o.d],now:1});
  const r2=await critiqueDiscussion(r1,{conflicts:['x'],participants:[a.d,o.d]});
  const texts=anonymousView(r2).answers.map(x=>x.text).sort();
  assert.deepEqual(texts,['A1','O2\nCHANGED: no']);
});

test('discussion: seeded order is a deterministic permutation',()=>{
  assert.deepEqual(seededOrder(3,'s'),seededOrder(3,'s'));
  assert.deepEqual([...seededOrder(4,'t')].sort(),[0,1,2,3]);
  const seen=new Set(Array.from({length:40},(_,i)=>seededOrder(3,'k'+i).join()));
  assert.ok(seen.size>=4,'shuffles vary with the seed');
});

test('discussion: one seat per vendor, bounded question',async()=>{
  const x=seat('openai','a',say('x')),y=seat('openai','b',say('y'));
  await assert.rejects(startDiscussion({id:'d6',seed:'seed-d6-0123456789abcdef',question:'q',reason:'r',participants:[x.d,y.d],now:1}),/one-seat-per-vendor/);
  await assert.rejects(startDiscussion({id:'d7',seed:'seed-d7-0123456789abcdef',question:' ',reason:'r',participants:[x.d],now:1}),/question-invalid/);
});
