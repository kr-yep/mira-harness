// Cross-vendor review of every written-back result (owner 2026-11-20).
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,mkdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
import {QuotaReserveGate} from '../src/runtime/usage/quota-reserve.ts';

const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastText=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
const lastResult=c=>JSON.parse(lastText(c));
const usage=(openai,claude)=>({kind:'provider-quota-observations',admission:'observation-only',state:'settled',readAt:Date.now(),clockRegressed:false,
  maxAgeMs:600000,refreshAllowedInMs:0,routes:Object.fromEntries([['openai',openai],['claude',claude]].map(([route,used])=>
    [route,{state:'observed',stale:false,windows:[{id:'5h',usedPercent:used},{id:'week',usedPercent:10}]}]))});

/** Main runs as an Anthropic-family model; the only review route is pi-review with reviewModel. */
async function setup(t,responses,{reviewModel='openai-codex/gpt-6.1-sol:high',openaiUsed=30,policy={allPublications:true},drafter=false,
  drafterModel='openai-codex/gpt-6.1-sol:medium',mutate=o=>o,openError,extraFile=false}={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-review-policy-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),'export const a=0;\n');
  if(extraFile)writeFileSync(join(root,'b.ts'),'export const b=0;\n');
  const files=extraFile?['a.ts','b.ts']:['a.ts'];
  const source=join(dir,'source.txt');writeFileSync(source,'requirement');
  const faux=fauxProvider({provider:'anthropic',api:'review-policy-main',tokensPerSecond:0});faux.setResponses(responses);
  const models=createModels();models.setProvider(faux.provider);
  const view=()=>usage(openaiUsed,20);
  const monitor={view,viewForAdmission(route){const current=view();return {...current,routes:current.routes[route]?{[route]:current.routes[route]}:{}};},refresh:async()=>view()};
  const options={directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'anthropic',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files,writablePaths:files,execution:'trusted-local',
      checks:[{id:'unit',description:'a must be 1',executable:process.execPath,args:['-e',"process.exit(require('fs').readFileSync('a.ts','utf8').includes('a=1')?0:1)"],timeoutMs:5000}]},
    providerUsage:monitor,quotaReserve:new QuotaReserveGate(monitor),
    agentRoutes:[
      ...(drafter?[{route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'state'),loopChecks:['unit'],maxRepairs:1,
        grant:{id:'agent',expiresAt:Date.now()+60000,maxCalls:4,timeoutMs:60000,cwd:root,models:{[drafterModel]:'openai'},
          candidateWorkspace:{root:join(dir,'cand')}}}]:[]),
      {route:'pi-review',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'review-state'),
        grant:{id:'review',expiresAt:Date.now()+60000,maxCalls:3,timeoutMs:60000,cwd:root,models:{[reviewModel]:reviewModel.startsWith('anthropic/')?'claude':'openai'}}}],
    approveAgent:()=>true,reviewPolicy:policy};
  if(openError){
    try{await assert.rejects(openMain(mutate(options)),openError);}finally{rmSync(dir,{recursive:true,force:true});}
    return;
  }
  const main=await openMain(mutate(options));
  t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-review-policy-'));rmSync(dir,{recursive:true,force:true});});
  const state=key=>{const db=new DatabaseSync(join(dir,'main','main.sqlite'),{readOnly:true});
    try{const row=db.prepare('SELECT value FROM state WHERE key=?').get(key);return row&&JSON.parse(row.value);}finally{db.close();}};
  const receipts=prefix=>{const db=new DatabaseSync(join(dir,'main','main.sqlite'),{readOnly:true});
    try{return db.prepare('SELECT value FROM state WHERE key LIKE ?').all(prefix+'%').map(r=>JSON.parse(r.value));}finally{db.close();}};
  return {dir,root,main,faux,state,receipts,options};
}

/** Main reads a.ts and writes a=1 itself (the host checks and reviews before writing), then runs steps. */
const mainWrite=(record,after,extra={})=>[call('read_files',{paths:['a.ts']}),
  ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'Set a to 1.',...extra}),
  c=>{record.write=lastResult(c);record.review=record.write.review;return after.length?after[0](c):fauxAssistantMessage('done');},
  ...after.slice(1)];
const startChild=()=>call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],files:['a.ts']});
const loopLine=collected=>collected.response.split('\n').pop();

test('a Main-written file is reviewed by another vendor before it is written',async t=>{
  const r={};
  const f=await setup(t,mainWrite(r,[]));
  await f.main.run('direct','Make a equal 1.');
  assert.deepEqual(r.write.written,['a.ts'],JSON.stringify(r.write));
  assert.equal(r.review.state,'approved',JSON.stringify(r.review));
  assert.deepEqual(r.review.reviewer,{route:'pi-review',model:'openai-codex/gpt-6.1-sol:high',vendor:'openai'});
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
  const [receipt]=f.receipts('agent-publication-review:work:direct:receipt:');
  assert.equal(receipt.kind,'write');
  assert.equal(receipt.taskHash,digest({currentRequest:'Make a equal 1.'}));
  assert.equal(receipt.drafter,'main');assert.deepEqual(receipt.drafterFamilies,['anthropic']);
  assert.equal(receipt.reviewerFamily,'openai');assert.equal(receipt.sameFamily,false);assert.deepEqual(receipt.skipped,[]);
});

test('write_files sends the listed source files, read by the host, to the reviewer; a missing source fails before any review',async t=>{
  // Pilot 2026-11-21: a reviewer given only the changed file cannot check a summary against the inbox it came from.
  const out=join(mkdtempSync(join(tmpdir(),'mira-review-src-')),'prompts.jsonl');process.env.FAKE_PI_PROMPT_OUT=out;
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;rmSync(resolve(out,'..'),{recursive:true,force:true});});
  const r={};
  const write=sources=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],sources});
  const f=await setup(t,[call('read_files',{paths:['a.ts']}),
    ()=>write(['missing.txt']),
    c=>{r.missing=lastText(c);return write(['b.ts']);},
    c=>{r.write=lastResult(c);return fauxAssistantMessage('reviewed');}],{extraFile:true});
  await f.main.run('sources','Make a equal 1 as b.ts says.');
  assert.match(r.missing,/worker-source-missing|not|error/i);
  assert.equal(readFileSync(out,'utf8').trim().split('\n').length,1,'the failed call reached no reviewer');
  assert.equal(r.write.review.state,'approved',JSON.stringify(r.write));
  const prompt=JSON.parse(readFileSync(out,'utf8').trim());
  const body=JSON.parse(prompt.slice(prompt.indexOf('{"task"')));
  assert.deepEqual(body.sourceFiles,[{path:'b.ts',content:'export const b=0;\n'}]);
  assert.match(prompt,/sourceFiles/);
});

test('same-vendor review runs only when no other vendor is configured or available, and is labelled',async t=>{
  const r={};
  const f=await setup(t,mainWrite(r,[]),{reviewModel:'anthropic/claude-opus-5-5:xhigh'});
  await f.main.run('same','Make a equal 1.');
  assert.equal(r.review.state,'approved',JSON.stringify(r.review));
  assert.equal(r.review.reviewer.label,'同家審查');assert.equal(r.review.reviewer.vendor,'anthropic');
  const [receipt]=f.receipts('agent-publication-review:work:same:receipt:');
  assert.equal(receipt.sameFamily,true);assert.equal(receipt.reviewerFamily,'anthropic');
  assert.deepEqual(receipt.skipped.map(s=>s.family+':'+s.reason),['openai:not-configured','google:not-configured']);
});

test('a reviewer whose process died does not block later reviews on that route',async t=>{
  // Ablation 2026-11-30: after one aborted local review, every later review failed worker-pool-needs-reconciliation.
  const marker=join(mkdtempSync(join(tmpdir(),'mira-review-crash-')),'crashed');process.env.FAKE_PI_REVIEW_CRASH=marker;
  t.after(()=>{delete process.env.FAKE_PI_REVIEW_CRASH;rmSync(resolve(marker,'..'),{recursive:true,force:true});});
  const r={};
  const f=await setup(t,[call('read_files',{paths:['a.ts']}),
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'Set a to 1.'}),
    c=>{r.first=lastResult(c);return call('write_files',{files:[{path:'a.ts',content:'export const a=1; // one\n'}],note:'Set a to 1.'});},
    c=>{r.second=lastResult(c);return fauxAssistantMessage('done');}]);
  await f.main.run('crash','Make a equal 1.');
  assert.equal(r.first.review.state,'unavailable',JSON.stringify(r.first.review));assert.deepEqual(r.first.written,[]);
  assert.equal(r.second.review.state,'approved',JSON.stringify(r.second.review));
  assert.deepEqual(r.second.written,['a.ts']);
});

test('changes-requested is the counted verdict: writing the same content again returns it and nothing is written',async t=>{
  process.env.FAKE_PI_VERDICT='{"verdict":"changes-requested","feedback":"1. a.ts: wrong constant"}';t.after(()=>{delete process.env.FAKE_PI_VERDICT;});
  const r={};
  const f=await setup(t,mainWrite(r,[c=>{delete process.env.FAKE_PI_VERDICT;
      return call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'Set a to 1.'});},
    c=>{r.second=lastResult(c);return fauxAssistantMessage('changes requested');}]));
  await f.main.run('changes','Make a equal 1.');
  assert.deepEqual(r.write.written,[]);assert.deepEqual(r.write.notWritten,['a.ts']);
  assert.equal(r.review.state,'changes-requested');assert.match(r.review.feedback,/wrong constant/);
  assert.equal(r.second.review.state,'changes-requested');assert.ok(r.second.review.alreadyReviewed,'the same content is not re-asked');
  assert.match(r.second.review.feedback,/wrong constant/,'the counted feedback comes back with the earlier verdict');
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');
  assert.equal(f.receipts('agent-publication-review:work:changes:receipt:').length,1);
});

test('a second rejection focuses the review and asks Main to take the blockers to the owner',async t=>{
  const out=join(mkdtempSync(join(tmpdir(),'mira-review-round-')),'prompts.jsonl');
  process.env.FAKE_PI_PROMPT_OUT=out;
  const firstFeedback='【阻断】 a.ts: remove the debug statement. 【建议】 Add a comment.';
  process.env.FAKE_PI_VERDICT=JSON.stringify({verdict:'changes-requested',feedback:firstFeedback});
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;delete process.env.FAKE_PI_VERDICT;rmSync(resolve(out,'..'),{recursive:true,force:true});});
  const result={};
  const revised={files:[{path:'a.ts',content:'export const a=1; // revised\n'}],note:'Revise a.'};
  const f=await setup(t,mainWrite(result,[()=>{
    process.env.FAKE_PI_VERDICT=JSON.stringify({verdict:'changes-requested',feedback:'【阻断】 a.ts: still wrong.'});
    return call('write_files',revised);
  },c=>{result.second=lastResult(c);return call('write_files',revised);},
  c=>{result.repeated=lastResult(c);return fauxAssistantMessage('decision needed');}]));
  await f.main.run('rounds','Make a equal 1.');

  assert.equal(result.review.state,'changes-requested');
  assert.match(result.review.next,/Fix the 【阻断】 items/);
  assert.deepEqual(result.second.written,[]);
  assert.equal(result.second.review.state,'changes-requested');
  assert.match(result.second.review.next,/Stop retrying blindly.*unresolved 【阻断】.*owner.*one-line decision/);
  assert.equal(result.repeated.review.next,result.second.review.next);
  assert.ok(result.repeated.review.alreadyReviewed);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');

  f.faux.setResponses([call('read_files',{paths:['a.ts']}),
    call('write_files',{files:[{path:'a.ts',content:'export const a=1; // new request\n'}],note:'Set a again.'}),
    c=>{result.fresh=lastResult(c);return fauxAssistantMessage('changes requested');}]);
  await f.main.run('fresh','Set a again.');
  assert.match(result.fresh.review.next,/Fix the 【阻断】 items/);

  const prompts=readFileSync(out,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(prompts.length,3,'repeating the rejected result does not send a review');
  assert.match(prompts[0],/Only 【阻断】 items may return "verdict":"changes-requested"; if only 【建议】 remain.*"verdict":"approved"/);
  const [first,second,fresh]=prompts.map(prompt=>JSON.parse(prompt.slice(prompt.indexOf('{"task"'))));
  assert.equal(first.reReviewRound,undefined);
  assert.equal(second.reReviewRound,2);
  assert.equal(second.previousFeedback,firstFeedback);
  assert.match(second.reviewFocus,/Check only.*previous 【阻断】.*new ship-blocking bug.*Do not expand scope/);
  assert.equal(fresh.reReviewRound,undefined);
});

test('a review packet excludes feedback from a superseded revision of the same root request',async t=>{
  const result={};
  const f=await setup(t,mainWrite(result,[]));
  const previousRevision=f.main.binding.revision;
  await f.main.amend();
  await f.main.close();

  const out=join(f.dir,'prompts.jsonl');
  process.env.FAKE_PI_PROMPT_OUT=out;
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;});
  const db=new DatabaseSync(join(f.dir,'main','main.sqlite'));
  try{db.prepare('INSERT INTO state(key,value) VALUES(?,?)').run('agent-publication-review:work:root:receipt:old',JSON.stringify({
    binding:{workId:'work',revision:previousRevision},requestId:'old',state:'changes-requested',kind:'write',
    files:{'a.ts':digest('earlier candidate')},feedback:'【阻断】 withdrawn excerpt'}));}finally{db.close();}

  const current=await openMain(f.options);
  try{await current.run('root','Make a equal 1.');}finally{await current.close();}
  assert.equal(result.review.state,'approved');
  const prompt=JSON.parse(readFileSync(out,'utf8').trim());
  assert.doesNotMatch(prompt,/reReviewRound|withdrawn excerpt/);
});

test('with every reviewer unavailable nothing is written',async t=>{
  const r={};
  const f=await setup(t,mainWrite(r,[]),{openaiUsed:90});
  await f.main.run('reserve','Make a equal 1.');
  assert.deepEqual(r.write.written,[]);
  assert.equal(r.review.state,'unavailable');assert.match(r.review.reason,/no-reviewer-available/);
  assert.ok(r.review.skipped.some(s=>s.vendor==='openai'&&s.route==='pi-review'),JSON.stringify(r.review.skipped));
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');
  assert.equal(f.receipts('agent-publication-review:work:reserve:unavailable:').length,1);
});

test('a child-route result is reviewed by another vendor inside its loop, and apply_agent_files writes it without a second review',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  const out=join(mkdtempSync(join(tmpdir(),'mira-review-child-')),'prompts.jsonl');process.env.FAKE_PI_PROMPT_OUT=out;
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;rmSync(resolve(out,'..'),{recursive:true,force:true});});
  const r={};
  const f=await setup(t,[startChild(),
    c=>{r.requestId=lastResult(c).requestId;return call('collect_agent',{requestId:r.requestId,waitMs:60000});},
    c=>{r.collected=lastResult(c);r.prompts=readFileSync(out,'utf8').trim().split('\n').length;return call('apply_agent_files',{requestId:r.requestId});},
    c=>{r.applied=lastResult(c);return fauxAssistantMessage('done');}],
    {reviewModel:'anthropic/claude-opus-5-5:xhigh',drafter:true});
  await f.main.run('child','Make a equal 1.');
  const line=loopLine(r.collected);
  assert.match(line,/Review: approved by .*\(anthropic\)/,line);assert.ok(!line.includes('同家審查'),'another vendor reviewed it');
  assert.deepEqual(r.applied.written,['a.ts'],JSON.stringify(r.applied));
  assert.equal(r.applied.review.state,'approved');assert.ok(r.applied.review.alreadyReviewed,'the loop approval covers the applied files');
  assert.equal(readFileSync(out,'utf8').trim().split('\n').length,r.prompts,'no reviewer was asked again');
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
  // Main (anthropic) is recorded at open, so a later Main of another vendor still treats earlier Main drafts as Claude's.
  assert.deepEqual(f.state('agent-publication-review:work:drafters'),['anthropic','openai']);
});

test('a changes-requested verdict still blocks the same content in a later owner request',async t=>{
  process.env.FAKE_PI_VERDICT='{"verdict":"changes-requested","feedback":"1. a.ts: wrong constant"}';t.after(()=>{delete process.env.FAKE_PI_VERDICT;});
  const r={};
  const f=await setup(t,[...mainWrite(r,[c=>{delete process.env.FAKE_PI_VERDICT;return fauxAssistantMessage('changes requested');}]),
    call('read_files',{paths:['a.ts']}),
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'Set a to 1.'}),
    c=>{r.second=lastResult(c);return fauxAssistantMessage('still blocked');}]);
  await f.main.run('first','Make a equal 1.');
  await f.main.run('second','Write it anyway.');
  assert.equal(r.review.state,'changes-requested');
  assert.deepEqual(r.second.written,[]);
  assert.equal(r.second.review.state,'changes-requested');assert.ok(r.second.review.alreadyReviewed);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');
  assert.equal(f.receipts('agent-publication-review:work:').filter(v=>v.requestId&&v.files).length,1);
});

test('a re-dispatched child with identical output gets the earlier changes-requested, and Main cannot get it re-reviewed',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';process.env.FAKE_PI_VERDICT='{"verdict":"changes-requested","feedback":"1. a.ts: wrong constant"}';
  t.after(()=>{delete process.env.FAKE_PI_EDIT;delete process.env.FAKE_PI_VERDICT;});
  const r={};
  const collect=c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000});
  const f=await setup(t,[startChild(),collect,
    c=>{r.firstChild=lastResult(c);delete process.env.FAKE_PI_VERDICT;return startChild();},collect,
    c=>{r.secondChild=lastResult(c);return call('read_files',{paths:['a.ts']});},
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}]}),
    c=>{r.write=lastResult(c);return fauxAssistantMessage('changes requested');}],
    {reviewModel:'anthropic/claude-opus-5-5:xhigh',drafter:true});
  await f.main.run('redispatch','Make a equal 1.');
  const first=loopLine(r.firstChild),second=loopLine(r.secondChild);
  assert.match(first,/Review: changes requested by/,first);
  assert.equal(second,first,'the second child is answered with the counted verdict, not a new review');
  assert.equal(r.write.review.state,'changes-requested');assert.ok(r.write.review.alreadyReviewed);
  assert.deepEqual(r.write.written,[]);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');
  assert.equal(f.receipts('agent-publication-review:work:').filter(v=>v.requestId&&v.files).length,1);
});

test('without allPublications a changes-requested verdict still blocks writing that exact content',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';process.env.FAKE_PI_VERDICT='{"verdict":"changes-requested","feedback":"1. a.ts: wrong constant"}';
  t.after(()=>{delete process.env.FAKE_PI_EDIT;delete process.env.FAKE_PI_VERDICT;});
  const r={};
  const f=await setup(t,[startChild(),c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000}),
    c=>{r.child=lastResult(c);return call('read_files',{paths:['a.ts']});},
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}]}),
    c=>{r.write=lastResult(c);return fauxAssistantMessage('changes requested');}],
    {reviewModel:'anthropic/claude-opus-5-5:xhigh',drafter:true,policy:{allPublications:false}});
  await f.main.run('optional-rejected','Make a equal 1.');
  assert.match(loopLine(r.child),/Review: changes requested by/);
  assert.equal(r.write.review.state,'changes-requested',JSON.stringify(r.write));
  assert.deepEqual(r.write.written,[]);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=0;\n');
});

test('a child approval does not cover a file the child never had',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=export const a=1;\n';t.after(()=>{delete process.env.FAKE_PI_EDIT;});
  const r={};
  const f=await setup(t,[startChild(),c=>call('collect_agent',{requestId:lastResult(c).requestId,waitMs:60000}),
    c=>{r.collected=lastResult(c);return call('read_files',{paths:['a.ts','b.ts']});},
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'},{path:'b.ts',content:'export const b=1;\n'}]}),
    c=>{r.write=lastResult(c);return fauxAssistantMessage('reviewed again');}],
    {reviewModel:'anthropic/claude-opus-5-5:xhigh',drafter:true,extraFile:true});
  await f.main.run('narrow','Make a and b equal 1.');
  const loop=loopLine(r.collected);
  assert.match(loop,/Review: approved by/,loop);
  const receipts=f.receipts('agent-publication-review:work:narrow:receipt:');
  const child=receipts.find(v=>v.kind==='snapshot');
  assert.ok(!Object.hasOwn(child.files,'b.ts'),'b.ts was never given to the child, so its approval says nothing about it');
  assert.equal(r.write.review.alreadyReviewed,undefined,'the child approval was not reused for a write that includes b.ts');
  const fresh=receipts.find(v=>v.kind==='write');
  assert.ok(fresh&&Object.hasOwn(fresh.files,'b.ts'),'a new review covered b.ts');
});

test('an approval covers a changed file its reviewer saw only by hash only when that file is a host document image',async t=>{
  // A child snapshot records non-UTF-8 bytes as unseen. Only host document images may be written under such an approval;
  // a text change at that path is reviewed again. The control receipt without unseen is reused.
  for(const unseen of [['a.ts'],undefined]){
    const r={};
    const f=await setup(t,mainWrite(r,[]));
    const db=new DatabaseSync(join(f.dir,'main','main.sqlite'));
    try{db.prepare('INSERT INTO state(key,value) VALUES(?,?)').run('agent-publication-review:work:prior:receipt:r1',JSON.stringify({
      binding:{workId:'work',revision:1},requestId:'r1',route:'pi-review',model:'openai-codex/gpt-6.1-sol:high',state:'approved',kind:'snapshot',
      taskHash:digest({currentRequest:'Make a equal 1.'}),files:{'a.ts':createHash('sha256').update('export const a=1;\n').digest('hex')},...(unseen?{unseen}:{}),
      drafter:'pi-agent',drafterFamilies:['openai'],reviewerFamily:'anthropic',sameFamily:false,skipped:[],at:Date.now()}));}finally{db.close();}
    await f.main.run(unseen?'unseen':'seen','Make a equal 1.');
    assert.equal(r.review.state,'approved',JSON.stringify(r.review));
    assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
    if(unseen){
      assert.equal(r.review.alreadyReviewed,undefined,'an approval that never saw the text is not reused');
      assert.equal(f.receipts('agent-publication-review:work:unseen:receipt:').length,1);
    }else{
      assert.equal(r.review.alreadyReviewed,'r1');
      assert.equal(f.receipts('agent-publication-review:work:seen:receipt:').length,0);
    }
  }
});

test('a review policy refuses to open with a drafter of unknown vendor or without the quota reserve gate',async t=>{
  await setup(t,[],{drafter:true,drafterModel:'mystery/model-1:medium',openError:/review-drafter-family-unknown:pi-agent\/mystery\/model-1:medium/});
  await setup(t,[],{mutate:o=>{const {quotaReserve,...rest}=o;return rest;},openError:/review-policy-requires-quota-reserve/});
});

test('a paid OpenRouter model can never be a reviewer, so a blocked subscription never falls back to paying',async t=>{
  await setup(t,[],{reviewModel:'openrouter/anthropic/claude-opus-5.5:high',openError:/paid-model-not-allowed-for-review-or-discussion:pi-review/});
});

test('without allPublications, Main-only writes are written without review',async t=>{
  const r={};
  const f=await setup(t,mainWrite(r,[]),{policy:{allPublications:false}});
  await f.main.run('optional','Make a equal 1.');
  assert.deepEqual(r.write.written,['a.ts'],JSON.stringify(r.write));
  assert.equal(r.review,undefined);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
});

test('after a review ended with no reviewer available, writing the same content again sends one new review, not a replay',async t=>{
  // The first reviewer reply cannot be parsed, so the chain ends unavailable and nothing is written. The second write of
  // the same content is a new attempt with its own id; the first attempt's id is never sent again.
  const out=join(mkdtempSync(join(tmpdir(),'mira-review-retry-')),'prompts.jsonl');process.env.FAKE_PI_PROMPT_OUT=out;
  process.env.FAKE_PI_VERDICT='no verdict here';
  t.after(()=>{delete process.env.FAKE_PI_PROMPT_OUT;delete process.env.FAKE_PI_VERDICT;rmSync(resolve(out,'..'),{recursive:true,force:true});});
  const r={};
  const f=await setup(t,mainWrite(r,[()=>{delete process.env.FAKE_PI_VERDICT;
      return call('write_files',{files:[{path:'a.ts',content:'export const a=1;\n'}],note:'Set a to 1.'});},
    c=>{r.second=lastResult(c);return fauxAssistantMessage('done');}]));
  await f.main.run('retry','Make a equal 1.');
  assert.equal(r.review.state,'unavailable',JSON.stringify(r.review));assert.deepEqual(r.write.written,[]);
  assert.equal(r.second.review.state,'approved',JSON.stringify(r.second));assert.deepEqual(r.second.written,['a.ts']);
  assert.equal(readFileSync(out,'utf8').trim().split('\n').length,2,'one reviewer send per attempt');
  const [unavailable]=f.receipts('agent-publication-review:work:retry:unavailable:');
  const [receipt]=f.receipts('agent-publication-review:work:retry:receipt:');
  assert.ok(unavailable&&receipt);
  assert.match(unavailable.skipped.map(s=>s.reason).join(' '),/review-verdict-unparsed/);
  assert.equal(readFileSync(join(f.root,'a.ts'),'utf8'),'export const a=1;\n');
});

test('a review route may list a usual and a strongest model; Main picks the strongest for one request with set_review_strength',async t=>{
  const r={};let chosen;
  const top='openai-codex/gpt-6-astra:max';
  const f=await setup(t,[c=>call('set_review_strength',{strength:'top',reason:'changes a security check'}),
    c=>{chosen=lastResult(c);return call('read_files',{paths:['a.ts']});},...mainWrite(r,[]).slice(1)],
    {mutate:o=>{o.agentRoutes.at(-1).grant.models[top]='openai';return o;}});
  await f.main.run('top','Make a equal 1.');
  assert.deepEqual(chosen.reviewers,[{vendor:'openai',model:top}]);
  assert.equal(r.review.state,'approved',JSON.stringify(r.review));
  assert.equal(r.review.reviewer.model,top,'the strongest model reviewed this request');
  const r2={};f.faux.setResponses([call('read_files',{paths:['a.ts']}),
    ()=>call('write_files',{files:[{path:'a.ts',content:'export const a=1; // again\n'}],note:'Set a to 1 again.'}),
    c=>{r2.review=lastResult(c).review;return fauxAssistantMessage('done');}]);
  writeFileSync(join(f.root,'a.ts'),'export const a=0;\n');
  await f.main.run('next','Make a equal 1 again.');
  assert.equal(r2.review.reviewer.model,'openai-codex/gpt-6.1-sol:high','a later request is back to the usual model');
});

test('a review route listing models of two vendors, or more than two models, is refused at open',async t=>{
  await setup(t,[],{mutate:o=>{o.agentRoutes.at(-1).grant.models['anthropic/claude-opus-5-5:max']='claude';return o;},openError:/review-route-family-unknown:pi-review/});
  await setup(t,[],{mutate:o=>{Object.assign(o.agentRoutes.at(-1).grant.models,{'openai-codex/gpt-6-astra:max':'openai','openai-codex/gpt-6-luna:high':'openai'});return o;},
    openError:/review-route-needs-one-or-two-models:pi-review/});
});
