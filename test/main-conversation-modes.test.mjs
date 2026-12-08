// Privacy and discussion modes wired through Main (owner 2026-11-26; docs/history/pre-20261130/plans/routing-and-cost.md#privacy-and-discussion-modes).
// Child routes are real ChildAgentSession processes running fake Pi and fake Claude CLIs, so masking is checked on the
// prompt the child actually received and restoration on what Main is handed back.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync,existsSync,mkdirSync,readdirSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';

const fakePi=fileURLToPath(new URL('./fixtures/fake-pi-rpc.mjs',import.meta.url));
const fakeClaude=fileURLToPath(new URL('./fixtures/fake-claude-cli.mjs',import.meta.url));
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const lastText=c=>c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text;
const lastResult=c=>JSON.parse(lastText(c));
const finish=message=>fauxAssistantMessage(message);
const PI_MODEL='openai-codex/gpt-6.1-sol:high',CLAUDE_MODEL='claude-fable-5-2:high';

async function setup(t,responses,{privacy=false,discussion=false,fileText='export const a=0;\n',drafter=false,check,piModels={[PI_MODEL]:'openai'}}={}){
  const dir=mkdtempSync(join(tmpdir(),'mira-modes-'));const root=join(dir,'ws');mkdirSync(root);
  writeFileSync(join(root,'a.ts'),fileText);
  const source=join(dir,'source.txt');writeFileSync(source,'requirement');
  const faux=fauxProvider({api:'main-test',tokensPerSecond:Infinity});faux.setResponses(responses);
  const models=createModels();models.setProvider(faux.provider);
  const modes={privacy,discussion};
  const piOut=join(dir,'pi-prompts.jsonl'),claudeOut=join(dir,'claude-prompts.jsonl');
  process.env.FAKE_PI_PROMPT_OUT=piOut;process.env.FAKE_CLAUDE_PROMPT_OUT=claudeOut;
  const grant=(id,models)=>({id,expiresAt:Date.now()+60000,maxCalls:4,timeoutMs:60000,cwd:root,models});
  const options={directory:join(dir,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),
    grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
    sources:[{id:'source',description:'req',path:source}],
    workspace:{root,files:['a.ts'],writablePaths:['a.ts'],execution:'trusted-local',
      checks:[check??{id:'unit',description:'syntax',executable:process.execPath,args:['--check','a.ts'],timeoutMs:5000}]},
    conversationModes:()=>({...modes}),privacyRules:{terms:['Zephyrine']},
    agentRoutes:[
      {route:'pi-discuss',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'pi-discuss'),grant:grant('pd',piModels)},
      {route:'claude-discuss',kind:'claude',executable:process.execPath,prefixArgs:[fakeClaude],stateDir:join(dir,'claude-discuss'),grant:grant('cd',{[CLAUDE_MODEL]:'claude'})},
      ...(drafter?[{route:'pi-agent',kind:'pi',executable:process.execPath,prefixArgs:[fakePi],stateDir:join(dir,'pi-agent'),loopChecks:['unit'],maxRepairs:2,
        grant:{...grant('pa',{'openai-codex/gpt-6.1-sol:medium':'openai'}),candidateWorkspace:{root:join(dir,'cand')}}}]:[])],
    approveAgent:route=>['pi-discuss','claude-discuss','pi-agent'].includes(route)};
  const main=await openMain(options);
  t.after(async()=>{await main.close();delete process.env.FAKE_PI_PROMPT_OUT;delete process.env.FAKE_CLAUDE_PROMPT_OUT;
    delete process.env.FAKE_PI_VERDICT;delete process.env.FAKE_CLAUDE_RESPONSE;delete process.env.FAKE_CLAUDE_EXIT;delete process.env.FAKE_PI_EDIT;
    assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-modes-'));rmSync(dir,{recursive:true,force:true});});
  const prompts=file=>existsSync(file)?readFileSync(file,'utf8'):'';
  return {dir,main,modes,faux,piPrompts:()=>prompts(piOut),claudePrompts:()=>prompts(claudeOut)};
}

const QUESTION='Should Zephyrine (zeph@example.com) keep the nightly backup on the H100 or move it to the PC?';

test('discussion tools refuse while the owner has discussion mode off; the mode section says so',async t=>{
  let context,refused;
  const f=await setup(t,[c=>{context=JSON.stringify(c);return call('start_discussion',{question:QUESTION,reason:'judgment call'});},
    c=>{refused=lastText(c);return finish('ok');}]);
  await f.main.run('one','hello');
  assert.match(context,/Discussion mode is OFF/);
  assert.match(refused,/discussion-mode-off/);
  assert.equal(f.piPrompts(),'');assert.equal(f.claudePrompts(),'');
});

test('privacy and discussion on: blind masked round 1, anonymous restored view, one critique, reveal only after selection',async t=>{
  process.env.FAKE_PI_VERDICT='Keep it on [PRIVATE_1] side: the H100 is shared.\nCONCLUSION: move it';
  process.env.FAKE_CLAUDE_RESPONSE='Tell [PRIVATE_2] the PC disk is small.\nCONCLUSION: keep it';
  let context,view,listed,critique,reveal;
  const f=await setup(t,[c=>{context=JSON.stringify(c);return call('start_discussion',{question:QUESTION,reason:'judgment call'});},
    c=>{view=lastResult(c);return call('list_worker_results',{});},
    c=>{listed=lastText(c);return call('critique_discussion',{discussionId:view.discussionId,conflicts:['Where the backup should live']});},
    c=>{critique=lastResult(c);return call('finish_discussion',{discussionId:view.discussionId,label:'P',reason:'names the shared-host constraint'});},
    c=>{reveal=lastResult(c);return finish('done');}],{privacy:true,discussion:true});
  await f.main.run('one','where should the backup go?');
  assert.match(context,/Privacy mode is ON/);assert.match(context,/Discussion mode is ON/);
  // What left the machine: placeholders only, and round 1 carries no other answer.
  for(const sent of [f.piPrompts(),f.claudePrompts()]){
    assert.ok(sent,'both vendors were asked');
    assert.doesNotMatch(sent,/Zephyrine|zeph@example\.com/);assert.match(sent,/\[PRIVATE_1\]/);assert.match(sent,/\[PRIVATE_2\]/);
  }
  const firstPi=f.piPrompts().split('\n')[0];
  assert.doesNotMatch(firstPi,/Other answer/,'round 1 is blind');
  // What Main sees: restored text, labels only.
  assert.equal(view.state,'discussing');assert.deepEqual(view.answers.map(a=>a.label),['A','B']);
  const viewText=JSON.stringify(view);
  assert.match(viewText,/Zephyrine/);assert.match(viewText,/zeph@example\.com/);assert.doesNotMatch(viewText,/PRIVATE_/);
  assert.doesNotMatch(viewText,/openai|anthropic|claude|gpt|discuss-/i,'no vendor, model or route reaches Main before selection');
  // Discussion attempts are not reachable through the generic worker tools (they would de-anonymize answers).
  assert.doesNotMatch(listed,/pidiscuss-|claudediscuss-|claude-fable|gpt-6\.1-sol:high/);
  // The critique round ran once, masked, with the other answer anonymized.
  assert.equal(critique.round,2);assert.deepEqual(critique.answers.map(a=>a.label).sort(),['P','Q']);
  const secondPi=f.piPrompts().trim().split('\n')[1];
  assert.match(secondPi,/Other answer 1/);assert.match(secondPi,/Where the backup should live/);assert.doesNotMatch(secondPi,/Zephyrine/);
  // Reveal after selection.
  assert.equal(reveal.state,'finished');assert.equal(reveal.selected.label,'P');
  assert.deepEqual(reveal.seats.map(s=>s.vendor).sort(),['anthropic','openai']);
  const record=f.main.status().discussions;
  assert.equal(record.length,1);assert.equal(record[0].selected.label,'P');assert.ok(record[0].critique);
});

test('a discussion turn is delivered as Main\'s plain reply after finish_discussion',async t=>{
  // Smoke run 2026-11-26 (compare/run-00): Main replied in plain text after finish_discussion; that reply is now the answer.
  process.env.FAKE_PI_VERDICT='Sunday by Zeller.\nCONCLUSION: Sunday';
  process.env.FAKE_CLAUDE_RESPONSE='Sunday by the doomsday rule.\nCONCLUSION: Sunday';
  let context,view,reveal;
  const f=await setup(t,[c=>{context=JSON.stringify(c);return call('start_discussion',{question:'What weekday is 2032-02-29?',reason:'date arithmetic is error-prone'});},
    c=>{view=lastResult(c);return call('finish_discussion',{discussionId:view.discussionId,label:'A',reason:'shows its calculation'});},
    c=>{reveal=lastResult(c);return fauxAssistantMessage('Sunday');}],{discussion:true});
  const outcome=await f.main.run('one','what weekday is 2032-02-29?');
  assert.doesNotMatch(context,/finish_turn/);
  assert.match(reveal.next,/^Reply now with the selected answer/);
  assert.deepEqual(outcome,{state:'answered',message:'Sunday'});
});

test('privacy off sends the task-relevant text as written',async t=>{
  let view;
  const f=await setup(t,[call('start_discussion',{question:QUESTION,reason:'judgment call'}),
    c=>{view=lastResult(c);return finish('ok');}],{privacy:false,discussion:true});
  await f.main.run('one','where should the backup go?');
  assert.match(f.piPrompts(),/Zephyrine/);assert.match(f.claudePrompts(),/zeph@example\.com/);
  assert.equal(view.answers.length,2);
});

test('privacy on refuses a file-reading child route when a selected file holds private data',async t=>{
  let ticket;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1',files:['a.ts'],role:'coder'}),
    c=>{ticket=lastText(c);return finish('ok');}],{privacy:true,drafter:true,fileText:'// owner: Zephyrine\nexport const a=0;\n'});
  await f.main.run('one','fix a');
  assert.match(ticket,/privacy-mode-file-has-private-data/);
  assert.equal(f.piPrompts(),'','nothing reached the child');
});

// Review 2026-11-26 (Opus findings 1 and 7): repair turns are masked like the first prompt, and placeholders the child
// writes into its candidate copy are the values again once the turn settles.
test('privacy on: repair prompts are masked and candidate files are restored after the child stops',async t=>{
  process.env.FAKE_PI_EDIT='a.ts=// owner [PRIVATE_1]\nexport const a={turn};\n';
  const check={id:'unit',description:'a must be 2',executable:process.execPath,
    args:['-e',"if(!require('fs').readFileSync('a.ts','utf8').includes('a=2')){console.log('owner Zephyrine: a must be 2');process.exit(1)}"],timeoutMs:5000};
  let ticket,collected;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 2 for Zephyrine',files:['a.ts'],role:'coder'}),
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    c=>{collected=lastResult(c);return finish('ok');}],{privacy:true,drafter:true,check});
  await f.main.run('one','fix a');
  assert.equal(collected.state,'completed',JSON.stringify(collected).slice(0,400));
  const sent=f.piPrompts().trim().split('\n');
  assert.equal(sent.length,2,'first prompt and one repair');
  assert.doesNotMatch(f.piPrompts(),/Zephyrine/);
  assert.match(sent[1],/a must be 2/);assert.match(sent[1],/\[PRIVATE_1\]/);
  const files=readdirSync(join(f.dir,'cand'),{recursive:true}).filter(p=>String(p).endsWith('a.ts'));
  assert.equal(files.length,1);
  assert.equal(readFileSync(join(f.dir,'cand',String(files[0])),'utf8'),'// owner Zephyrine\nexport const a=2;\n');
});

// Review fixes 2026-11-26 (Sol findings P4, P6): checks see the restored candidate (the same bytes the review and the
// publication see), and placeholders this conversation never issued are reported to Main instead of passing silently.
test('privacy on: checks see restored candidate text; unissued placeholders are reported',async t=>{
  const seenDir=mkdtempSync(join(tmpdir(),'mira-modes-seen-'));t.after(()=>rmSync(seenDir,{recursive:true,force:true}));
  const seen=join(seenDir,'seen.txt').replace(/\\/g,'/');
  process.env.FAKE_PI_EDIT='a.ts=// owner [PRIVATE_1] and [PRIVATE_9]\nexport const a={turn};\n';
  const check={id:'unit',description:'record what the check sees',executable:process.execPath,
    args:['-e',"require('fs').appendFileSync('"+seen+"',require('fs').readFileSync('a.ts','utf8'))"],timeoutMs:5000};
  let ticket,collected;
  const f=await setup(t,[call('start_agent',{agent:'openai',model:'openai-codex/gpt-6.1-sol:medium',withhold:[],brief:'Make a equal 1 for Zephyrine',files:['a.ts'],role:'coder'}),
    c=>{ticket=lastResult(c);return call('collect_agent',{requestId:ticket.requestId,waitMs:60000});},
    c=>{collected=lastText(c);return finish('ok');}],{privacy:true,drafter:true,check});
  await f.main.run('one','fix a');
  const checked=readFileSync(seen,'utf8');
  assert.match(checked,/owner Zephyrine/,'the check ran on restored text');assert.doesNotMatch(checked,/PRIVATE_1/);
  assert.match(collected,/never issued \(\[PRIVATE_9\]\)/,collected.slice(0,600));
  assert.doesNotMatch(f.piPrompts(),/Zephyrine/);
});

// Review fix 2026-11-26 (Sol finding D4): the same question in a later owner request is a new discussion, not the old one.
test('the same question in two owner requests runs two discussions',async t=>{
  process.env.FAKE_PI_VERDICT='Sunday.\nCONCLUSION: Sunday';process.env.FAKE_CLAUDE_RESPONSE='Sunday.\nCONCLUSION: Sunday';
  const views=[];const turn=()=>[call('start_discussion',{question:'What weekday is 2032-02-29?',reason:'date arithmetic'}),
    c=>{const v=lastResult(c);views.push(v);return call('finish_discussion',{discussionId:v.discussionId,label:'A',reason:'shows its work'});},
    c=>fauxAssistantMessage('Sunday')];
  const f=await setup(t,[...turn(),...turn()],{discussion:true});
  await f.main.run('one','what weekday is 2032-02-29?');await f.main.run('two','again: what weekday is 2032-02-29?');
  assert.equal(views.length,2);assert.notEqual(views[0].discussionId,views[1].discussionId);
  assert.equal(f.main.status().discussions.length,2);
  assert.equal(f.piPrompts().trim().split('\n').length,2,'each request asked the vendor once');
});

// Opus finding 3: usage groups in read_resources must not map answer lengths to vendors.
test('read_resources usage does not show discussion seats',async t=>{
  let resources;
  const f=await setup(t,[call('start_discussion',{question:QUESTION,reason:'judgment call'}),call('read_resources',{}),
    c=>{resources=lastText(c);return finish('ok');}],{discussion:true});
  await f.main.run('one','where should the backup go?');
  assert.doesNotMatch(resources,/"route":"(?:pi|claude)-discuss"[^{}]*"out"/);
});

// Opus finding 5: a vendor that fails does not hold later discussions or Main's next turn, and a question with fewer
// than two answers may be asked again.
test('a failed seat is recorded as sent-unknown; later discussions and turns go on',async t=>{
  process.env.FAKE_CLAUDE_EXIT='1';
  const views=[];
  const f=await setup(t,[call('start_discussion',{question:QUESTION,reason:'first'}),
    c=>{views.push(lastResult(c));return call('start_discussion',{question:'Is 6 x 7 equal to 42?',reason:'second'});},
    c=>{views.push(lastResult(c));return call('start_discussion',{question:QUESTION,reason:'again'});},
    c=>{views.push(lastResult(c));return finish('ok');}],{discussion:true});
  await f.main.run('one','discuss');
  assert.deepEqual(views.map(v=>[v.state,v.missing]),[['not-enough-answers',1],['not-enough-answers',1],['not-enough-answers',1]]);
  assert.equal(f.claudePrompts().trim().split('\n').length,3,'the failed vendor is asked again each time');
  assert.notEqual(views[0].discussionId,views[2].discussionId,'a retry is a new discussion');
  f.faux.setResponses([finish('second turn')]);
  const next=await f.main.run('two','hello again');
  assert.equal(next.message,'second turn');
});

// Opus finding 4: a worker conversation is never half masked, and an earlier masked turn still restores after the switch.
test('privacy off after a masked discussion still restores placeholders a provider repeats',async t=>{
  process.env.FAKE_PI_VERDICT='About [PRIVATE_1].\nCONCLUSION: x';
  let first,second;
  const f=await setup(t,[call('start_discussion',{question:QUESTION,reason:'r'}),
    c=>{first=lastResult(c);f.modes.privacy=false;return call('start_discussion',{question:'Follow-up about the backup?',reason:'r'});},
    c=>{second=lastResult(c);return finish('ok');}],{privacy:true,discussion:true});
  await f.main.run('one','discuss');
  assert.match(JSON.stringify(first),/About Zephyrine/);
  assert.match(JSON.stringify(second),/About Zephyrine/,'restored although this round was sent unmasked');
});

// ask_advisor (owner 2026-11-30: slim advisor on the discussion seats).
test('ask_advisor works with discussion off, asks Claude first, masks private text and restores the answer',async t=>{
  process.env.FAKE_CLAUDE_RESPONSE='Keep it on the PC for [PRIVATE_1].';
  let context,result;
  const f=await setup(t,[c=>{context=JSON.stringify(c);return call('ask_advisor',{question:QUESTION,why:'storage trade-off'});},
    c=>{result=lastResult(c);return finish('done');}],{privacy:true});
  await f.main.run('one','where should the backup go?');
  assert.match(context,/ask_advisor is not a discussion and stays available/);
  assert.equal(result.vendor,'anthropic');assert.equal(result.model,CLAUDE_MODEL);
  assert.match(result.answer,/for Zephyrine/,'placeholders are restored in the answer');
  assert.doesNotMatch(f.claudePrompts(),/Zephyrine|zeph@example\.com/);assert.match(f.claudePrompts(),/storage trade-off/);
  assert.equal(f.piPrompts(),'','one advisor only');
});

test('ask_advisor falls back to the next vendor and honours a named vendor',async t=>{
  process.env.FAKE_CLAUDE_EXIT='1';process.env.FAKE_PI_VERDICT='Move it.';
  const results=[];
  const f=await setup(t,[call('ask_advisor',{question:'Is 6 x 7 equal to 42?',why:'check'}),
    c=>{results.push(lastResult(c));return call('ask_advisor',{question:'Is 6 x 7 equal to 42?',why:'again',vendor:'openai'});},
    c=>{results.push(lastResult(c));return finish('ok');}]);
  await f.main.run('one','ask');
  assert.equal(results[0].vendor,'openai');assert.equal(results[0].unavailable[0].vendor,'anthropic');
  assert.equal(results[1].vendor,'openai');assert.equal(results[1].unavailable,undefined);
  assert.equal(f.claudePrompts().trim().split('\n').length,1,'the named vendor skips Claude');
});

test('start_discussion with strength top seats each vendor\'s strongest listed model, and its critique round keeps it',async t=>{
  process.env.FAKE_PI_VERDICT='Sunday.\nCONCLUSION: Sunday';process.env.FAKE_CLAUDE_RESPONSE='Sunday.\nCONCLUSION: Sunday';
  const TOP='openai-codex/gpt-6-astra:max';let view,critique,reveal;
  const f=await setup(t,[()=>call('start_discussion',{question:'What weekday is 2032-02-29?',reason:'hard',strength:'top'}),
    c=>{view=lastResult(c);return call('critique_discussion',{discussionId:view.discussionId,conflicts:['none']});},
    c=>{critique=lastResult(c);return call('finish_discussion',{discussionId:view.discussionId,label:critique.answers[0].label,reason:'clear'});},
    c=>{reveal=lastResult(c);return finish('Sunday');}],{discussion:true,piModels:{[PI_MODEL]:'openai',[TOP]:'openai'}});
  await f.main.run('one','what weekday is 2032-02-29?');
  assert.equal(critique.round,2,JSON.stringify(critique));
  assert.equal(reveal.state,'finished',JSON.stringify(reveal));
  assert.equal(reveal.seats.find(s=>s.vendor==='openai').model,TOP);
  assert.equal(f.piPrompts().trim().split('\n').length,2,'both rounds reached the Pi seat');
});
