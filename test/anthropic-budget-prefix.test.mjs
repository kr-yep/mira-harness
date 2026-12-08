import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentSystemPrompt,normalizeContext} from '@earendil-works/pi-ai';
import {anthropicProvider} from '@earendil-works/pi-ai/providers/anthropic';
import {openMain} from '../src/runtime/main/main.ts';
import {resolveBudgetPolicy,captureTurnBudget,mainInitialSystemMessages,mainStablePrefixMessages,STABLE_PREFIX_SECTIONS} from '../src/runtime/usage/main-request-budget.ts';

const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const budgetFromPrompt=prompt=>{
 const match=prompt.match(/<main_request_budget>\s*([\s\S]*?)\s*<\/main_request_budget>/);
 return match?JSON.parse(match[1]):null;
};

function setupAnthropicFaux(apiName='anthropic-test',native=()=>true){
 const faux=fauxProvider({provider:'anthropic',api:apiName,tokensPerSecond:Infinity});
 const models=createModels();
 models.setProvider(faux.provider);
 const origGetModel=models.getModel.bind(models);
 const patchedModels=new Proxy(models,{get(target,key){
  if(key==='getModel')return (provider,id)=>{
   const m=origGetModel(provider,id);
   if(!m)return m;
   return {
    ...m,
    compat:{
     supportsMidConvoSystemMessages:native(),
     supportsMidConvoToolChanges:native(),
     supportsMidConvoEffort:true
    }
   };
  };
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 }});
 return {faux,models:patchedModels};
}

async function nativePayloads(contexts){
 const models=createModels();models.setProvider(anthropicProvider());
 const model=models.getModel('anthropic','claude-opus-5-5'),payloads=[];
 assert.equal(model.compat?.supportsMidConvoToolChanges,true);
 assert.ok(contexts[0].messages[0].toolsAdded?.length,'native initial tools are required');
 let networkCalls=0;const original=globalThis.fetch;
 globalThis.fetch=async()=>{networkCalls++;throw Error('NETWORK_FORBIDDEN');};
 try{for(const context of contexts){let payload;
  await models.streamSimple(model,context,{apiKey:'sk-ant-oat01-OFFLINE-FIXTURE-NOT-A-CREDENTIAL',maxRetries:0,
   onPayload:value=>{payload=structuredClone(value);throw Error('CAPTURED_BEFORE_TRANSPORT');}}).result();
  assert.ok(payload,'installed SDK payload hook must run');payloads.push(payload);
 }}finally{globalThis.fetch=original;}
 assert.equal(networkCalls,0);return payloads;
}
const withoutCache=value=>Array.isArray(value)?value.map(withoutCache):value&&typeof value==='object'
 ?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='cache_control').map(([key,v])=>[key,withoutCache(v)])):value;
const wireBlocks=payload=>payload.messages.flatMap(message=>{
 // SDK-managed empty effort observations are transient, unlike budget/content blocks.
 if(message.role==='system'&&message.output_config&&Array.isArray(message.content)&&message.content.length===0)return [];
 const content=typeof message.content==='string'?[{type:'text',text:message.content}]:message.content;
 return content.map(block=>({role:message.role,block:withoutCache(block)}));
});

test('initial baseline ordering preserves contents and later deltas; malformed history fails closed',()=>{
 const user={role:'user',content:'Initial request',timestamp:1};
 const baseline={role:'system',content:'',sections:{main_request_budget:'snapshot'},toolsAdded:[{name:'finish_turn'}],timestamp:2};
 const assistant={role:'assistant',content:[],timestamp:3};
 const later={role:'system',content:'',sections:{main_request_budget:'next input'},timestamp:4};
 const original=[user,baseline,assistant,later],before=structuredClone(original);
 const result=mainInitialSystemMessages(original);
 assert.deepEqual(original,before);assert.deepEqual(result,[baseline,user,assistant,later]);
 assert.equal(result[0],baseline);assert.equal(result.at(-1),later);
 assert.equal(mainInitialSystemMessages(result),result);
 for(const messages of [[],[user],[user,assistant,baseline],
  [user,{...baseline,toolsAdded:[]}],
  [user,{...baseline,toolsAdded:undefined,sections:{...baseline.sections,toolsAdded:[{name:'invented'}]}}],
  [user,{...baseline,toolsRemoved:[{name:'finish_turn'}]}]])
  assert.throws(()=>mainInitialSystemMessages(messages),/main-initial-system-baseline-missing/);
 // A standing (unbounded) grant renders no budget section, so a baseline without one is valid.
 assert.deepEqual(mainInitialSystemMessages([user,{...baseline,sections:{}}]),[{...baseline,sections:{}},user]);
});

test('native section-per-input-v1 keeps budget stable across 3 rounds, appends on second input, and replays safely',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-budget-'));
 const {faux,models}=setupAnthropicFaux('native-3rounds');
 const expiresAt=Date.now()+60000;
 const config={
  directory:dir,
  workId:'work',
  models,
  sources:[],
  authorize:async()=>({apiKey:'test'}),
  grant:{id:'finite-anthropic',provider:'anthropic',model:'faux-1',maxCalls:6,expiresAt}
 };
 let main=await openMain(config);
 t.after(async()=>{
  await main.close();
  assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-native-budget-'));
  rmSync(dir,{recursive:true,force:true});
 });

 const seenContexts=[];
 faux.setResponses([
  c=>{
   seenContexts.push(normalizeContext(c));
   return call('read_resources',{});
  },
  c=>{
   seenContexts.push(normalizeContext(c));
   return call('list_worker_results',{});
  },
  c=>{
   seenContexts.push(normalizeContext(c));
   return fauxAssistantMessage('Turn 1 complete.');
  },
  c=>{
   seenContexts.push(normalizeContext(c));
   return fauxAssistantMessage('Turn 2 complete.');
  }
 ]);

 const ans1=await main.run('one','Initial user request');
 assert.equal(ans1.state,'answered');
 assert.equal(seenContexts.length,3);

 const b1=budgetFromPrompt(getCurrentSystemPrompt(seenContexts[0].messages));
 const b2=budgetFromPrompt(getCurrentSystemPrompt(seenContexts[1].messages));
 const b3=budgetFromPrompt(getCurrentSystemPrompt(seenContexts[2].messages));
 assert.ok(b1&&b2&&b3);
 assert.deepEqual([b1,b2,b3],[{remainingCalls:6},{remainingCalls:6},{remainingCalls:6}]);

 assert.equal(getCurrentSystemPrompt(seenContexts[0].messages),getCurrentSystemPrompt(seenContexts[1].messages));
 assert.equal(getCurrentSystemPrompt(seenContexts[1].messages),getCurrentSystemPrompt(seenContexts[2].messages));
 assert.equal(main.status().resources.main.counted,3);

 const ans2=await main.run('two','Second user request');
 assert.equal(ans2.state,'answered');
 assert.equal(seenContexts.length,4);
 const b4=budgetFromPrompt(getCurrentSystemPrompt(seenContexts[3].messages));
 assert.ok(b4);
 assert.deepEqual(b4,{remainingCalls:3});

 // Preserve actual old native budget-owner messages, not merely a flattened latest value.
 const owner=seenContexts[0].messages.findIndex(m=>m.role==='system'&&m.sections?.main_request_budget);
 assert.ok(owner>=0);
 for(const context of seenContexts.slice(1))assert.deepEqual(context.messages[owner],seenContexts[0].messages[owner]);
 const budgetMessages=seenContexts[3].messages.filter(m=>m.role==='system'&&m.sections?.main_request_budget);
 assert.equal(budgetMessages.length,2);assert.notEqual(budgetMessages[0].sections.main_request_budget,budgetMessages[1].sections.main_request_budget);
 const payloads=await nativePayloads(seenContexts);
 assert.ok(payloads[0].tools.length>4,'Main gets its full tool list');
 assert.equal(payloads[0].system.length,2,'OAuth identity plus immutable initial system text');
 for(let index=1;index<payloads.length;index++){
  assert.deepEqual(payloads[index].tools,payloads[0].tools);
  assert.deepEqual(payloads[index].system,payloads[0].system);
  const previous=wireBlocks(payloads[index-1]),current=wireBlocks(payloads[index]);
  assert.deepEqual(current.slice(0,previous.length),previous,'old wire blocks must survive each generation and next user input');
 }

 await main.close();
 main=await openMain(config);
 const replay=await main.run('one','Initial user request');
 assert.deepEqual(replay,ans1);
 assert.equal(faux.state.callCount,4);
 const replay2=await main.run('two','Second user request');
 assert.deepEqual(replay2,ans2);
 assert.equal(faux.state.callCount,4);
});

test('budget policy resolution enforces pinning, compatibility, and malformed rejection',()=>{
 const journalValues=new Map();
 const j={
  get:(k)=>structuredClone(journalValues.get(k)),
  fixed:(k,v)=>{journalValues.set(k,structuredClone(v));}
 };
 const compatModel={compat:{supportsMidConvoSystemMessages:true,supportsMidConvoToolChanges:true}};
 const incompatModel={compat:{supportsMidConvoSystemMessages:false,supportsMidConvoToolChanges:true}};

 const p1=resolveBudgetPolicy({journal:j,conversationKey:'conversation:work:1',newConversation:true,provider:'anthropic',model:compatModel});
 assert.equal(p1,'section-per-input-v2');
 assert.deepEqual(j.get('main-request-budget-policy:conversation:work:1'),{mode:'section-per-input-v2'});
 for(const mode of ['section-per-input-v1','section-per-input-v2']){
  const pinned={get:()=>({mode}),fixed:()=>assert.fail('pinned mode must not be rewritten')};
  assert.equal(resolveBudgetPolicy({journal:pinned,conversationKey:'pinned',newConversation:true,provider:'anthropic',model:compatModel}),mode);
  assert.equal(resolveBudgetPolicy({journal:pinned,conversationKey:'pinned',newConversation:false,provider:'anthropic',model:incompatModel}),'legacy');
 }

 const j2={get:(k)=>structuredClone(journalValues.get(k)),fixed:(k,v)=>{journalValues.set(k,structuredClone(v));}};
 const p2=resolveBudgetPolicy({journal:j2,conversationKey:'conversation:work:legacy',newConversation:false,provider:'anthropic',model:compatModel});
 assert.equal(p2,'legacy');
 assert.equal(j2.get('main-request-budget-policy:conversation:work:legacy'),undefined);

 const p3=resolveBudgetPolicy({journal:j2,conversationKey:'conversation:work:incompat',newConversation:true,provider:'anthropic',model:incompatModel});
 assert.equal(p3,'legacy');
 assert.equal(j2.get('main-request-budget-policy:conversation:work:incompat'),undefined);

 assert.equal(resolveBudgetPolicy({journal:j,conversationKey:'conversation:work:1',newConversation:false,provider:'faux',model:compatModel}),'legacy');
 assert.equal(resolveBudgetPolicy({journal:j,conversationKey:'conversation:work:1',newConversation:false,provider:'anthropic',model:incompatModel}),'legacy');
 assert.deepEqual(j.get('main-request-budget-policy:conversation:work:1'),{mode:'section-per-input-v2'},'switching back restores the saved mode');

 const jBad={get:()=>({mode:'unsupported-mode'}),fixed:()=>{}};
 assert.throws(()=>resolveBudgetPolicy({journal:jBad,conversationKey:'conversation:work:bad',newConversation:false,provider:'anthropic',model:compatModel}),/invalid-main-request-budget-policy/);
 for(const value of [null,[],{mode:'section-per-input-v1',extra:true},{mode:'section-per-input-v3'}])assert.throws(()=>resolveBudgetPolicy({journal:{get:()=>value,fixed:()=>{}},conversationKey:'bad',newConversation:false,provider:'anthropic',model:compatModel}),/invalid-main-request-budget-policy/);
 assert.equal(resolveBudgetPolicy({journal:{get:()=>undefined,fixed:()=>assert.fail('invalid compat cannot be pinned')},conversationKey:'bad-flags',newConversation:true,provider:'anthropic',model:{compat:{supportsMidConvoSystemMessages:'true',supportsMidConvoToolChanges:1}}}),'legacy');
});

test('native mode fails closed when existing input lacks budget snapshot',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-missing-'));
 const {faux,models}=setupAnthropicFaux('native-missing');
 const config={directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),grant:{id:'finite-anthropic',provider:'anthropic',model:'faux-1',maxCalls:3,expiresAt:Date.now()+60000}};
 const main=await openMain(config);
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 const convKey='conversation:work:1';
 main.journal.fixed('input:'+convKey+':old-req',{message:'Legacy input without snapshot'});
 await assert.rejects(()=>main.run('old-req','Legacy input without snapshot'),/missing-turn-budget-snapshot/);
});

test('shared grant exhaustion blocks persisted stale turn observation on resume',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-exhaust-'));
 const {faux,models}=setupAnthropicFaux('native-exhaust');
 const config={directory:dir,isolatedConversationStorage:true,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),grant:{id:'finite-shared',provider:'anthropic',model:'faux-1',maxCalls:2,expiresAt:Date.now()+60000}};
 const main=await openMain(config),other=await openMain({...config,workId:'other'});
 t.after(async()=>{await main.close();await other.close();rmSync(dir,{recursive:true,force:true});});
 const snapshot=captureTurnBudget(main.journal,'conversation:work:1','main-input','Resume stale input');
 assert.equal(snapshot.remainingCalls,2);
 faux.setResponses([()=>fauxAssistantMessage('Call used.'),
  ()=>fauxAssistantMessage('Call used.')]);
 assert.equal((await other.run('other-1','Use first call')).state,'answered');
 assert.equal((await other.run('other-2','Use second call')).state,'answered');
 const blocked=await main.run('main-input','Resume stale input');
 assert.equal(blocked.state,'blocked');
 assert.equal(faux.state.callCount,2);
 assert.deepEqual(main.journal.get('turn-budget:conversation:work:1:main-input'),snapshot);
});

test('input and snapshot persist atomically; idempotent retry does not refresh shared counts',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-atomic-'));
 const {faux,models}=setupAnthropicFaux('native-atomic');
 const config={directory:dir,isolatedConversationStorage:true,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'atomic',provider:'anthropic',model:'faux-1',maxCalls:3,expiresAt:Date.now()+60000}};
 let main=await openMain(config);
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 const key='conversation:work:1';
 main.journal.fixed('turn-budget:'+key+':conflict',{existing:true});
 assert.throws(()=>main.journal.fixedBatch([['input:'+key+':conflict',{message:'must roll back'}],['turn-budget:'+key+':conflict',{changed:true}]]),/main-state-conflict/);
 assert.equal(main.journal.get('input:'+key+':conflict'),undefined);
 const snapshot=captureTurnBudget(main.journal,key,'one','Persist once');
 assert.deepEqual(main.journal.get('input:'+key+':one'),{message:'Persist once'});
 const resources=main.journal.resources;main.journal.resources=()=>assert.fail('must reuse persisted budget');
 assert.deepEqual(captureTurnBudget(main.journal,key,'one','Persist once'),snapshot);
 assert.throws(()=>captureTurnBudget(main.journal,key,'one','Different input'),/main-state-conflict/);
 main.journal.resources=resources;
 await main.close();
 const other=await openMain({...config,workId:'other'});
 faux.setResponses([()=>fauxAssistantMessage('Shared count changed.'),c=>{
  assert.equal(budgetFromPrompt(getCurrentSystemPrompt(normalizeContext(c).messages)).remainingCalls,3);
  return fauxAssistantMessage('Original observation restored.');
 }]);
 try{assert.equal((await other.run('consume','Use a shared call')).state,'answered');}finally{await other.close();}
 main=await openMain(config);
 assert.deepEqual(main.journal.get('turn-budget:'+key+':one'),snapshot);
 assert.equal((await main.run('one','Persist once')).state,'answered');
 assert.equal(main.status().resources.main.counted,2);
 assert.equal(faux.state.callCount,2);
});

test('expiry between rounds blocks send despite unexpired input snapshot',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-expiry-'));
 const {faux,models}=setupAnthropicFaux('native-expiry');
 const realNow=Date.now;let now=realNow();Date.now=()=>now;
 const main=await openMain({directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'finite-expiry',provider:'anthropic',model:'faux-1',maxCalls:3,expiresAt:now+60000}});
 t.after(async()=>{Date.now=realNow;await main.close();rmSync(dir,{recursive:true,force:true});});
 faux.setResponses([c=>{
  assert.equal(budgetFromPrompt(getCurrentSystemPrompt(normalizeContext(c).messages)).expired,false);
  now+=60001;return call('list_worker_results',{});
 }]);
 assert.equal((await main.run('one','Expired after first response')).state,'blocked');
 assert.equal(faux.state.callCount,1);
});

test('unmarked legacy revision stays on original generation budgets after native model becomes available',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-legacy-'));let native=false;
 const {faux,models}=setupAnthropicFaux('legacy-to-native',()=>native);
 const config={directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'legacy',provider:'anthropic',model:'faux-1',maxCalls:4,expiresAt:Date.now()+60000}};
 let main=await openMain(config);
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 const budgets=[];faux.setResponses([c=>{
  budgets.push(budgetFromPrompt(getCurrentSystemPrompt(normalizeContext(c).messages)));
  return call('list_worker_results',{});
 },c=>{
  budgets.push(budgetFromPrompt(getCurrentSystemPrompt(normalizeContext(c).messages)));
  return fauxAssistantMessage('Legacy complete.');
 }]);
 const answer=await main.run('one','Legacy input');
 assert.equal(answer.state,'answered');assert.deepEqual(budgets.map(b=>b.remainingCalls),[4,3]);
 await main.close();native=true;main=await openMain(config);
 assert.equal(main.journal.get('main-request-budget-policy:conversation:work:1'),undefined);
 assert.deepEqual(await main.run('one','Legacy input'),answer);
 assert.equal(faux.state.callCount,2);
});

test('unknown send preserves accounting and blocks new input without new snapshot',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-unknown-'));
 const {faux,models}=setupAnthropicFaux('native-unknown');
 const main=await openMain({directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'unknown',provider:'anthropic',model:'faux-1',maxCalls:3,expiresAt:Date.now()+60000}});
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 faux.setResponses([fauxAssistantMessage('',{stopReason:'error',errorMessage:'Synthetic unknown transport'})]);
 assert.equal((await main.run('one','Unknown transport')).state,'blocked');
 assert.equal(main.journal.calls()[0].state,'unconfirmed');
 await assert.rejects(()=>main.run('two','Must not replay'),/main-prior-request-needs-resume/);
 assert.equal(main.journal.get('turn-budget:conversation:work:1:two'),undefined);
 assert.equal(main.status().resources.main.counted,1);assert.equal(faux.state.callCount,1);
});

test('v2 view keeps only stable sections in the leading baseline and is idempotent',()=>{
 const user={role:'user',content:'Initial request',timestamp:1};
 const baseline={role:'system',content:'base text',toolsAdded:[{name:'finish_turn'}],timestamp:2,sections:{
  main_request_budget:'budget',tool_history_protocol:'thp',mira:'mira',main_policy:'policy',
  continuation:'',work_history:'history',context_index:'index',future_section:'new',tool_disclosure:'disclosure'}};
 const assistant={role:'assistant',content:[],timestamp:3};
 const later={role:'system',content:'',sections:{context_index:'index 2'},timestamp:4};
 const original=[user,baseline,assistant,later],before=structuredClone(original);
 const result=mainStablePrefixMessages(original);
 assert.deepEqual(original,before);
 assert.deepEqual(result,[
  {...baseline,sections:{tool_history_protocol:'thp',mira:'mira',main_policy:'policy',tool_disclosure:'disclosure'}},
  user,
  {role:'system',content:'',timestamp:2,sections:{main_request_budget:'budget',continuation:'',work_history:'history',context_index:'index',future_section:'new'}},
  assistant,later]);
 assert.equal(result[3],assistant);assert.equal(result[4],later);
 assert.equal(mainStablePrefixMessages(result),result,'re-applying a split view is a no-op');
 assert.ok(Object.isFrozen(STABLE_PREFIX_SECTIONS));
 assert.deepEqual(mainStablePrefixMessages([baseline,user,assistant]),result.slice(0,4),'an already-ordered v1 view splits identically');
 for(const messages of [[],[user],[baseline],[user,{...baseline,toolsAdded:[]}]])
  assert.throws(()=>mainStablePrefixMessages(messages),/main-initial-system-baseline-missing/);
 // Without a budget section (standing grant) the split still works and re-applying it is a no-op.
 const bare=mainStablePrefixMessages([user,{...baseline,sections:{mira:'only stable'}}]);
 assert.deepEqual(bare[2].sections,{});assert.equal(mainStablePrefixMessages(bare),bare);
});

const firstPayload=async(main,faux,requestId,message)=>{
 let seen;faux.setResponses([c=>{seen=normalizeContext(c);return fauxAssistantMessage('done');}]);
 assert.equal((await main.run(requestId,message)).state,'answered');
 return {context:seen,payload:(await nativePayloads([seen]))[0]};
};

test('v2 leading system and tools are byte-identical across new conversations; revision state follows the user',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-v2-'));
 const {faux,models}=setupAnthropicFaux('native-v2-prefix');
 const config={directory:dir,isolatedConversationStorage:true,models,sources:[],authorize:async()=>({apiKey:'test'}),toolDisclosure:'on-demand-v1',
  grant:{id:'v2-prefix',provider:'anthropic',model:'faux-1',maxCalls:4,expiresAt:Date.now()+60000}};
 const a=await openMain({...config,workId:'alpha'}),b=await openMain({...config,workId:'beta'});
 t.after(async()=>{await a.close();await b.close();rmSync(dir,{recursive:true,force:true});});
 const first=await firstPayload(a,faux,'a1','First work request');
 const second=await firstPayload(b,faux,'b1','Second work request');
 assert.deepEqual(a.journal.get('main-request-budget-policy:conversation:alpha:1'),{mode:'section-per-input-v2'});
 assert.deepEqual(second.payload.tools,first.payload.tools);
 assert.deepEqual(second.payload.system,first.payload.system,'stable cached prefix must not depend on work, revision or budget');
 for(const {payload} of [first,second]){
  const system=JSON.stringify(payload.system);
  for(const name of ['main_request_budget','context_index'])assert.ok(!system.includes('<'+name+'>'),name+' must leave the cached system block');
  assert.ok(system.includes('<main_policy>'));
  const blocks=wireBlocks(payload),userAt=blocks.findIndex(b=>b.role==='user'),moved=blocks.findIndex(b=>b.role==='system'&&b.block.text?.includes('<main_request_budget>'));
  assert.ok(userAt>=0&&moved>userAt,'revision-dependent sections follow the initial user');
  assert.ok(blocks[moved].block.text.includes('<context_index>'));
 }
 assert.equal(budgetFromPrompt(getCurrentSystemPrompt(second.context.messages)).remainingCalls,3,'budget observation stays visible to the model');
});

test('pinned v1 revision keeps all baseline sections in the leading system block',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-v1-pin-'));let native=false;
 const {faux,models}=setupAnthropicFaux('native-v1-pin',()=>native);
 const config={directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),toolDisclosure:'on-demand-v1',
  grant:{id:'v1-pin',provider:'anthropic',model:'faux-1',maxCalls:2,expiresAt:Date.now()+60000}};
 let main=await openMain(config);
 main.journal.fixed('main-request-budget-policy:conversation:work:1',{mode:'section-per-input-v1'});
 await main.close();native=true;main=await openMain(config);
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 const {payload}=await firstPayload(main,faux,'one','Pinned v1 input');
 const system=JSON.stringify(payload.system);
 for(const name of ['main_request_budget','context_index','main_policy'])assert.ok(system.includes('<'+name+'>'),name+' stays in v1 system');
 assert.ok(!wireBlocks(payload).some(b=>b.role==='system'&&b.block.text?.includes('<main_request_budget>')));
});

test('a standing (unbounded) grant renders no budget section on native Anthropic Main; the cached prefix still holds across two inputs',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-native-standing-'));
 const {faux,models}=setupAnthropicFaux('native-standing');
 const main=await openMain({directory:dir,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'standing',provider:'anthropic',model:'faux-1',maxCalls:Number.MAX_SAFE_INTEGER,expiresAt:253370764800000}});
 t.after(async()=>{await main.close();rmSync(dir,{recursive:true,force:true});});
 const seen=[],take=reply=>c=>{seen.push(normalizeContext(c));return reply;};
 faux.setResponses([take(call('read_resources',{})),take(fauxAssistantMessage('one')),take(fauxAssistantMessage('two'))]);
 assert.equal((await main.run('one','First request')).state,'answered');
 assert.equal((await main.run('two','Second request')).state,'answered');
 assert.deepEqual(main.journal.get('main-request-budget-policy:conversation:work:1'),{mode:'section-per-input-v2'});
 for(const context of seen)assert.equal(budgetFromPrompt(getCurrentSystemPrompt(context.messages)),null);
 const payloads=await nativePayloads(seen);
 for(const payload of payloads)assert.ok(!JSON.stringify(payload).includes('main_request_budget'));
 for(let i=1;i<payloads.length;i++){
  assert.deepEqual(payloads[i].system,payloads[0].system);assert.deepEqual(payloads[i].tools,payloads[0].tools);
  const previous=wireBlocks(payloads[i-1]),current=wireBlocks(payloads[i]);
  assert.deepEqual(current.slice(0,previous.length),previous,'old wire blocks survive each generation and the next input');
 }
});
