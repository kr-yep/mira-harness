import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openrouterMainConnection,openrouterModels,worstCaseMicros,compactionTokens} from '../src/runtime/providers/openrouter-main.ts';
import {quotaRefusalText} from '../src/runtime/usage/quota-reserve.ts';

const NOW=Date.parse('2026-12-07T12:00:00Z');
const model={id:'x/cheap',provider:'openrouter',api:'openai-completions',maxTokens:1000,cost:{input:2,output:10,cacheRead:0,cacheWrite:0}};
const context={messages:[{role:'user',content:'a'.repeat(1998)}]};

test('worst case: every request byte as an input token plus the full output the send allows, at catalogue price, with a 25% margin',()=>{
  const bytes=Buffer.byteLength(JSON.stringify(context));
  assert.equal(worstCaseMicros(model,context),Math.ceil(((bytes*2+1000*10)/1e6)*1.25*1e6));
  const big={...model,maxTokens:200_000};
  assert.equal(worstCaseMicros(big,{messages:[]}),Math.ceil(((Buffer.byteLength('{"messages":[]}')*2+200_000*10)/1e6)*1.25*1e6),
    'no hidden cap: the output limit is the one sent');
  assert.equal(worstCaseMicros({...model,maxTokens:0},{messages:[]}),Math.ceil(((Buffer.byteLength('{"messages":[]}')*2+65536*10)/1e6)*1.25*1e6),
    'a model with no listed limit is sent 65536');
});

function setup(limitMicros,monthlyUsd=0,clock={t:NOW}){
  const dir=mkdtempSync(join(tmpdir(),'mira-or-main-'));
  const sent=[];
  const c=openrouterMainConnection({piCli:'unused',budgetPath:join(dir,'b.sqlite'),limitMicros,storePath:null,now:()=>clock.t,
    credential:async()=>'sk-test',keyUsage:async()=>({usageMonthlyUsd:typeof monthlyUsd==='function'?monthlyUsd():monthlyUsd})});
  return {c,dir,sent,done:()=>{c.close();rmSync(dir,{recursive:true,force:true});}};
}

test('a send the month cannot cover is refused before anything leaves, and the owner reads why',async()=>{
  const {c,done}=setup(10_000); // USD 0.01
  try{
    await assert.rejects(c.authorize(undefined,{id:'m1',model,context}),/^Error: quota-openrouter-budget:monthly-budget$/);
    assert.equal(c.budget.resources().pendingRequests,0);
    assert.match(quotaRefusalText('quota-openrouter-budget:monthly-budget','openrouter'),/沒有送出去.*OpenRouter 這個月的花費上限/);
  }finally{done();}
});

test('the month opens from the key\'s own month-to-date spend; a reservation settles to the reported cost',async()=>{
  const {c,done}=setup(50_000_000,1.5);
  try{
    const auth=await c.authorize(undefined,{id:'m1',model,context});
    assert.equal(auth.apiKey,'sk-test');assert.equal(auth.maxTokens,1000,'the output limit the hold assumed is sent');
    let r=c.budget.resources();
    assert.equal(r.externalSpentUsd??0,0);assert.equal(r.pendingRequests,1);
    assert.equal(r.committedUsd,1.5+worstCaseMicros(model,context)/1e6,'opening spend plus the hold');
    c.authorize.settle('m1','completed',{usage:{cost:{total:0.0042,totalFromProvider:true}}});
    r=c.budget.resources();
    assert.equal(r.pendingRequests,0);assert.equal(Math.round(r.committedUsd*1e6),1_500_000+4200);
  }finally{done();}
});

test('the model list adds Pi\'s newer store entries and drops batch variants',()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-or-store-'));
  try{
    const store=join(dir,'s.json');
    writeFileSync(store,JSON.stringify({openrouter:{models:[{type:'chat',id:'qwen/qwen9-new',provider:'openrouter',api:'openai-completions',
      cost:{input:1,output:2,cacheRead:0,cacheWrite:0},maxTokens:1000,contextWindow:1000},{type:'chat',id:'qwen/qwen9-new:batch',provider:'openrouter',
      api:'openai-completions',cost:{input:1,output:2,cacheRead:0,cacheWrite:0}}]}}));
    const ids=openrouterModels(store).map(m=>m.id);
    assert.ok(ids.includes('qwen/qwen9-new'));
    assert.ok(!ids.some(i=>i.endsWith(':batch')));
    assert.ok(openrouterModels(null).length>100,'the installed catalog alone still lists the OpenRouter models');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('an unknown outcome is charged its whole hold at once; nothing is left pending for later guessing',async()=>{
  const {c,done}=setup(50_000_000);
  try{
    await c.authorize(undefined,{id:'a',model,context});await c.authorize(undefined,{id:'b',model,context});
    c.authorize.settle('a','not-started');c.authorize.settle('b','unconfirmed');
    const r=c.budget.resources();
    assert.equal(r.pendingRequests,0);
    assert.equal(Math.round(r.spentUsd*1e6),worstCaseMicros(model,context),'the unsent one costs nothing, the unknown one its hold');
  }finally{done();}
});

test('a catalogue estimate or a broken total never settles a send: only the billed figure OpenRouter reports does',async()=>{
  const {c,done}=setup(50_000_000);
  try{
    for(const [id,cost] of [['est',{total:0.0001,totalFromProvider:false}],['nan',{total:Number.NaN,totalFromProvider:true}],['neg',{total:-1,totalFromProvider:true}]]){
      await c.authorize(undefined,{id,model,context});
      c.authorize.settle(id,'completed',{usage:{cost}});
    }
    assert.equal(Math.round(c.budget.resources().spentUsd*1e6),3*worstCaseMicros(model,context),'each charged at its hold');
  }finally{done();}
});

test('the owner changing the monthly cap keeps the ledger and its charges, under the new cap',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-or-cap-'));
  const open=limitMicros=>openrouterMainConnection({piCli:'unused',budgetPath:join(dir,'b.sqlite'),limitMicros,storePath:null,now:()=>NOW,
    credential:async()=>'sk-test',keyUsage:async()=>({usageMonthlyUsd:0})});
  try{
    let c=open(50_000_000);await c.authorize(undefined,{id:'a',model,context});
    c.authorize.settle('a','completed',{usage:{cost:{total:0.01,totalFromProvider:true}}});c.close();
    c=open(20_000_000);await c.authorize(undefined,{id:'b',model,context});
    const r=c.budget.resources();
    assert.equal(r.monthlyLimitUsd,20);assert.ok(r.committedUsd>=0.01,'the earlier charge is still counted');
    c.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('opening a connection never creates the ledger; the first paid send does',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-or-lazy-'));
  try{
    const c=openrouterMainConnection({piCli:'unused',budgetPath:join(dir,'b.sqlite'),limitMicros:50_000_000,storePath:null,now:()=>NOW,
      credential:async()=>'sk-test',keyUsage:async()=>({usageMonthlyUsd:0})});
    assert.equal(existsSync(join(dir,'b.sqlite')),false);
    await c.authorize(undefined,{id:'a',model,context});
    assert.equal(existsSync(join(dir,'b.sqlite')),true);c.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('a paid child is compacted once one call costs a twentieth of its allowance to resend, before a dearer price tier, never below 64k',()=>{
  const m=(cost,contextWindow=1_000_000)=>({cost:{input:0,output:0,cacheRead:0,cacheWrite:0,...cost},contextWindow});
  assert.equal(compactionTokens(m({input:4,cacheRead:0.2}),1),250_000,'USD 0.05 a call at the cache-read rate');
  assert.equal(compactionTokens(m({input:0.8}),1),64_000,'no cache rate: the input rate, and the floor');
  assert.equal(compactionTokens(m({input:0.05,cacheRead:0.001}),1),undefined,'cheap enough that only Pi\u2019s own trigger applies');
  assert.equal(compactionTokens(m({input:2,cacheRead:0.1,tiers:[{inputTokensAbove:272_000,input:4}]}),1),272_000,'stops before the dearer tier');
  assert.equal(compactionTokens(m({input:4,cacheRead:0.2},200_000),1),undefined,'above Pi\u2019s own trigger it is left to Pi');
});

test('maxOutputTokens caps both the hold and the sent maxTokens, and concurrent opens read key usage once',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-or-opt-'));
  let keyReads=0;
  const big={...model,maxTokens:65536};
  const c=openrouterMainConnection({piCli:'unused',budgetPath:join(dir,'b.sqlite'),limitMicros:50_000_000,storePath:null,maxOutputTokens:4096,now:()=>NOW,
    credential:async()=>'sk-test',keyUsage:async()=>{keyReads++;await new Promise(r=>setTimeout(r,15));return {usageMonthlyUsd:0.5};}});
  try{
    const [a,b]=await Promise.all([c.authorize(undefined,{id:'c1',model:big,context}),c.authorize(undefined,{id:'c2',model:big,context})]);
    assert.equal(keyReads,1,'concurrent opens share one key-usage fetch');
    assert.equal(a.maxTokens,4096);assert.equal(b.maxTokens,4096);
    assert.equal(worstCaseMicros(big,context,4096),Math.ceil(((Buffer.byteLength(JSON.stringify(context))*2+4096*10)/1e6)*1.25*1e6));
  }finally{c.close();rmSync(dir,{recursive:true,force:true});}
});
