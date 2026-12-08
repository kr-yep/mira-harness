import test from 'node:test';
import assert from 'node:assert/strict';
import {askAdvisor,advisorSeats,advisorPrompt} from '../src/runtime/main/ask-advisor.ts';

const seat=(family,model,reply,log=[])=>({family,route:family+'-discuss',model,ask:async(prompt,key)=>{log.push({family,key,prompt});
  if(reply instanceof Error)throw reply;return reply;}});

test('advisor seats follow the cross-vendor order and skip Main\'s own vendor', ()=>{
  const seats=[seat('google','g'),seat('openai','o'),seat('anthropic','c')];
  assert.deepEqual(advisorSeats(seats,'local').map(s=>s.family),['anthropic','openai','google']);
  assert.deepEqual(advisorSeats(seats,'anthropic').map(s=>s.family),['openai','google']);
  assert.deepEqual(advisorSeats(seats,'local','google').map(s=>s.family),['google']);
  assert.deepEqual(advisorSeats(seats,'local','anthropic').map(s=>s.family),['anthropic'],'a named vendor is used even if first');
});

test('the first vendor that answers is used; unavailable ones are listed', async()=>{
  const log=[];
  const record=await askAdvisor({question:'Which plan?',why:'two plans conflict',key:'k1',now:5,seats:[
    seat('anthropic','c',{state:'unavailable',reason:'quota-reserve'},log),
    seat('openai','o',new Error('outage'),log),
    seat('google','g',{state:'answered',text:'Plan B, because ...'},log)]});
  assert.equal(record.answer.vendor,'google');assert.equal(record.answer.model,'g');assert.match(record.answer.text,/Plan B/);
  assert.deepEqual(record.tried.map(t=>[t.vendor,t.reason]),[['anthropic','quota-reserve'],['openai','outage']]);
  assert.deepEqual(log.map(l=>l.key),['k1:anthropic','k1:openai','k1:google'],'stable per-vendor keys, so a replay reuses attempts');
  assert.match(log[0].prompt,/two plans conflict/);assert.match(log[0].prompt,/Which plan\?/);
});

test('stops after the first answer and reports when nobody answers', async()=>{
  const log=[];
  const one=await askAdvisor({question:'q',why:'w',key:'k',now:1,seats:[seat('anthropic','c',{state:'answered',text:'yes'},log),seat('openai','o',{state:'answered',text:'no'},log)]});
  assert.equal(one.answer.vendor,'anthropic');assert.equal(log.length,1);
  const none=await askAdvisor({question:'q',why:'w',key:'k',now:1,seats:[seat('anthropic','c',{state:'answered',text:'  '})]});
  assert.equal(none.answer,undefined);assert.deepEqual(none.tried.map(t=>t.reason),['empty-answer']);
});

test('rejects an empty or oversized question and a missing reason', async()=>{
  await assert.rejects(askAdvisor({question:' ',why:'w',key:'k',now:1,seats:[]}),/advisor-question-invalid/);
  await assert.rejects(askAdvisor({question:'x'.repeat(12001),why:'w',key:'k',now:1,seats:[]}),/advisor-question-invalid/);
  await assert.rejects(askAdvisor({question:'q',why:' ',key:'k',now:1,seats:[]}),/advisor-why-required/);
  assert.match(advisorPrompt('Q','W'),/no tools/);
});

test('a stopped call throws instead of returning an empty record, and asks no further vendor', async()=>{
  const ac=new AbortController(),log=[];
  const first={family:'anthropic',route:'claude-discuss',model:'c',ask:async(p,key)=>{log.push(key);ac.abort();return {state:'unavailable',reason:'aborted'};}};
  await assert.rejects(askAdvisor({question:'q',why:'w',key:'k',now:1,signal:ac.signal,seats:[first,seat('openai','o',{state:'answered',text:'x'},log)]}),/abort/i);
  assert.deepEqual(log,['k:anthropic']);
});
