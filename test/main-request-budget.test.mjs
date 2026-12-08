import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {join,resolve,sep} from 'node:path';import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentSystemPrompt,normalizeContext} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {mainRequestBudget} from '../src/runtime/usage/main-request-budget.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const budget=context=>JSON.parse(getCurrentSystemPrompt(normalizeContext(context).messages)
 .match(/<main_request_budget>\s*([\s\S]*?)\s*<\/main_request_budget>/)[1]);

test('generation snapshot is immutable across usage changes and new admissions',async()=>{
 const values=new Map(),api={taskId:7,memo:async(name,...args)=>{if(args.length===2&&!values.has(name))values.set(name,args[0]);return values.get(name);}};
 let remaining=3;const journal={calls:()=>remaining===3?[]:[{id:'main:7:request:1:0',state:'pending'}],resources:()=>({maxCalls:3,counted:3-remaining,remainingCalls:remaining,expiresAt:100,expired:false})};
 const before=await mainRequestBudget(journal,api,'main',{});remaining=0;
 assert.deepEqual(await mainRequestBudget(journal,api,'main',{}),before);assert.equal(before.remainingCalls,3);
});

for(const state of ['completed','pending','unconfirmed'])test('legacy '+state+' generation cannot acquire a new request prefix',async()=>{
 let reads=0,writes=0;const api={taskId:7,memo:async(_name,...args)=>{if(args.length===2)writes++;return undefined;}};
 const journal={calls:()=>[{id:'main:7:request:1:0',state}],resources:()=>{reads++;throw Error('legacy snapshot must not change');}};
 assert.equal(await mainRequestBudget(journal,api,'main',{}),undefined);assert.equal(reads,0);assert.equal(writes,0);
});

test('Main receives latest finite-grant counts without a resource-read round and replay consumes no new calls',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-request-budget-')),faux=fauxProvider({api:'request-budget-test',tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);const expiresAt=Date.now()+60000;
 const config={directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),grant:{id:'finite',provider:'faux',model:'faux-1',maxCalls:3,expiresAt}};
 let main=await openMain(config);t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-request-budget-'));rmSync(dir,{recursive:true,force:true});});
 const seen=[];faux.setResponses([c=>{seen.push(budget(c));const prompt=getCurrentSystemPrompt(normalizeContext(c).messages);
  assert.ok(prompt.indexOf('Mira main policy')<prompt.indexOf('<main_request_budget>'));return call('list_worker_results',{});},c=>{
  assert.equal(c.messages.at(-1).role,'toolResult');seen.push(budget(c));return fauxAssistantMessage('Finite observation retained.');},c=>{
  seen.push(budget(c));return fauxAssistantMessage('Remaining call used.');}]);
 const answer=await main.run('one','Complete this finite task.');assert.equal(answer.state,'answered');
 assert.deepEqual(seen,[{remainingCalls:3},{remainingCalls:2}],'Main sees only the remaining count of a finite grant');
 await main.close();main=await openMain(config);assert.deepEqual(await main.run('one','Complete this finite task.'),answer);assert.equal(faux.state.callCount,2);
 assert.equal((await main.run('two','Finish the next task.')).state,'answered');assert.deepEqual(seen[2].remainingCalls,1);
 assert.equal(main.status().resources.main.remainingCalls,0);assert.equal(faux.state.callCount,3);
});

test('another work consuming the shared grant cannot be hidden by an older Main instance',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-request-budget-')),faux=fauxProvider({api:'request-budget-shared-test',tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);const config={directory:dir,isolatedConversationStorage:true,workId:'work',models,sources:[],grant:{id:'finite',provider:'faux',model:'faux-1',maxCalls:1,expiresAt:Date.now()+60000}};
 const authorize=async()=>({apiKey:'test'});const main=await openMain({...config,authorize}),other=await openMain({...config,workId:'other',authorize});
 t.after(async()=>{await main.close();await other.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-request-budget-'));rmSync(dir,{recursive:true,force:true});});
 assert.equal(main.status().resources.main.remainingCalls,1);
 faux.setResponses([c=>{assert.equal(budget(c).remainingCalls,1);return fauxAssistantMessage('Shared call used.');}]);
 assert.equal((await other.run('one','Use the shared call.')).state,'answered');
 assert.equal((await main.run('one','One call cannot manufacture another.')).state,'blocked');assert.equal(faux.state.callCount,1);
 assert.equal(main.status().calls.length,1);assert.equal(main.status().resources.main.remainingCalls,0);
});

test('the standing (unbounded) grant shows Main no budget section at all',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-request-budget-')),faux=fauxProvider({api:'request-budget-unbounded-test',tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);
 const main=await openMain({directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'standing',provider:'faux',model:'faux-1',maxCalls:Number.MAX_SAFE_INTEGER,expiresAt:253370764800000}});
 t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-request-budget-'));rmSync(dir,{recursive:true,force:true});});
 let prompt;faux.setResponses([c=>{prompt=getCurrentSystemPrompt(normalizeContext(c).messages);return fauxAssistantMessage('ok');}]);
 assert.equal((await main.run('one','hello')).state,'answered');
 assert.ok(prompt.includes('Mira main policy'));assert.ok(!prompt.includes('main_request_budget'),'no budget text for an unbounded grant');
 assert.ok(!prompt.includes('<continuation>'),'an empty continuation is left out');
 for(const gone of ['start_pi','start_local','route_project','observedAt','piWorkers','localWorker','workerUsage','(revision'])assert.ok(!prompt.includes(gone),gone+' is not shown');
 assert.ok(prompt.includes('Replying without a tool call ends the turn; write the reply once.'));
});
