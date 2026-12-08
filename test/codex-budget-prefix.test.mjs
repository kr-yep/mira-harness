import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,normalizeContext} from '@earendil-works/pi-ai';
import {openaiCodexProvider} from '@earendil-works/pi-ai/providers/openai-codex';
import {stream as codexStream} from '@earendil-works/pi-ai/api/openai-codex-responses';
import {openMain} from '../src/runtime/main/main.ts';
import {resolveBudgetPolicy} from '../src/runtime/usage/main-request-budget.ts';

// openai-codex Main: the per-generation legacy budget rewrote the last system item every round. New codex
// conversations use the native per-input sections, so each real wire body must extend the previous one.
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const solCompat={supportsOpenAIGrammarTools:true,supportsAdditionalTools:true,supportsToolSearch:true,supportsMidConvoSystemMessages:true,supportsMidConvoEffort:true};

function setupCodexFaux(){
 const faux=fauxProvider({provider:'openai-codex',api:'codex-test',tokensPerSecond:Infinity});
 const models=createModels();models.setProvider(faux.provider);
 const original=models.getModel.bind(models);
 const patched=new Proxy(models,{get(target,key){
  if(key==='getModel')return (provider,id)=>{const m=original(provider,id);return m&&{...m,compat:solCompat};};
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 }});
 return {faux,models:patched};
}

// Real pi-ai openai-codex body builder, stopped in onPayload before any connection.
// Pi 1.7.0 sends the system prompt and the tool list as the first input items (developer messages), not as the
// `instructions` and `tools` fields; the cached prefix is the input array itself.
const systemItem=b=>JSON.stringify(b.input.find(x=>x.role==='developer'&&!x.type));
const toolsItem=b=>JSON.stringify(b.input.find(x=>x.type==='additional_tools'));
async function codexBodies(contexts){
 const models=createModels();models.setProvider(openaiCodexProvider());
 const model=models.getModel('openai-codex','gpt-6.1-sol');
 assert.deepEqual(model.compat,solCompat,'installed Sol metadata is what this test models');
 const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
 // Not a credential: the builder only reads an account id claim before onPayload.
 const apiKey=[b64({alg:'none'}),b64({'https://api.openai.com/auth':{chatgpt_account_id:'offline'}}),'x'].join('.');
 let network=0;const fetch=globalThis.fetch;globalThis.fetch=async()=>{network++;throw Error('NETWORK_FORBIDDEN');};
 const bodies=[];
 try{for(const context of contexts){let body;
  // Main's own provider is not configured offline, so call the installed codex API stream directly.
  for await(const event of codexStream(model,context,{apiKey,sessionId:'offline',transport:'sse',maxRetries:0,
   onPayload:v=>{body=structuredClone(v);throw Error('CAPTURED_BEFORE_TRANSPORT');}}))
   if(event.type==='error'&&!String(event.error?.errorMessage).includes('CAPTURED_BEFORE_TRANSPORT'))throw Error(event.error?.errorMessage);
  assert.ok(body,'payload hook must run');bodies.push(body);
 }}finally{globalThis.fetch=fetch;}
 assert.equal(network,0);return bodies;
}

test('new openai-codex Main pins per-input budget; every wire body extends the previous one',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-codex-budget-'));
 const {faux,models}=setupCodexFaux();
 const config={directory,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'codex',provider:'openai-codex',model:'faux-1',maxCalls:8,expiresAt:Date.now()+60000}};
 const main=await openMain(config);
 t.after(async()=>{await main.close();rmSync(directory,{recursive:true,force:true});});
 const seen=[];const take=reply=>c=>{seen.push(normalizeContext(c));return reply;};
 faux.setResponses([take(call('read_resources',{})),take(call('list_worker_results',{})),
  take(call('read_resources',{})),take(fauxAssistantMessage('one')),
  take(call('read_resources',{})),take(fauxAssistantMessage('two'))]);
 assert.equal((await main.run('one','First request')).state,'answered');
 assert.equal((await main.run('two','Second request')).state,'answered');
 assert.equal(seen.length,6);
 const bodies=await codexBodies(seen);
 const text=v=>JSON.stringify(v);
 const budgets=bodies.at(-1).input.filter(item=>text(item).includes('main_request_budget'));
 assert.equal(budgets.length,2,'one budget observation per input, appended');
 for(let i=1;i<bodies.length;i++){
  assert.ok(systemItem(bodies[0])&&toolsItem(bodies[0]),'system prompt and tools are sent');
  assert.equal(systemItem(bodies[i]),systemItem(bodies[0]),'system prompt fixed');
  assert.equal(toolsItem(bodies[i]),toolsItem(bodies[0]),'tools fixed');
  assert.equal(bodies[i].prompt_cache_key,'offline');
  const before=bodies[i-1].input.map(text),now=bodies[i].input.map(text);
  assert.deepEqual(now.slice(0,before.length),before,`round ${i+1} must extend round ${i}`);
 }
 assert.ok(!systemItem(bodies[0]).includes('main_request_budget'),'budget is not in the cached system prompt');
});

test('codex budget policy: native for new compatible conversations, legacy kept, incompatible refused',()=>{
 const store=new Map(),journal={get:k=>structuredClone(store.get(k)),fixed:(k,v)=>store.set(k,structuredClone(v))};
 const sol={compat:solCompat};
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:true,provider:'openai-codex',model:sol}),'section-per-input-v2');
 assert.deepEqual(store.get('main-request-budget-policy:new'),{mode:'section-per-input-v2'});
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:false,provider:'openai-codex',model:sol}),'section-per-input-v2');
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'old',newConversation:false,provider:'openai-codex',model:sol}),'legacy');
 const noAdditions={compat:{...solCompat,supportsAdditionalTools:false}};
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'plain',newConversation:true,provider:'openai-codex',model:noAdditions}),'legacy');
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'new',newConversation:false,provider:'openai-codex',model:noAdditions}),'legacy');
 // Anthropic-only compatibility shape does not qualify a codex conversation.
 assert.equal(resolveBudgetPolicy({journal,conversationKey:'other',newConversation:true,provider:'openai-codex',
  model:{compat:{supportsMidConvoSystemMessages:true,supportsMidConvoToolChanges:true}}}),'legacy');
});

test('a standing (unbounded) grant renders no budget section on openai-codex Main; every wire body still extends the previous one',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-codex-standing-'));
 const {faux,models}=setupCodexFaux();
 const main=await openMain({directory,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
  grant:{id:'codex-standing',provider:'openai-codex',model:'faux-1',maxCalls:Number.MAX_SAFE_INTEGER,expiresAt:253370764800000}});
 t.after(async()=>{await main.close();rmSync(directory,{recursive:true,force:true});});
 const seen=[];const take=reply=>c=>{seen.push(normalizeContext(c));return reply;};
 faux.setResponses([take(call('read_resources',{})),take(fauxAssistantMessage('one')),take(fauxAssistantMessage('two'))]);
 assert.equal((await main.run('one','First request')).state,'answered');
 assert.equal((await main.run('two','Second request')).state,'answered');
 const bodies=await codexBodies(seen),text=v=>JSON.stringify(v);
 for(const body of bodies)assert.ok(!text(body).includes('main_request_budget'));
 for(let i=1;i<bodies.length;i++){
  assert.ok(systemItem(bodies[0])&&toolsItem(bodies[0]));assert.equal(systemItem(bodies[i]),systemItem(bodies[0]));assert.equal(toolsItem(bodies[i]),toolsItem(bodies[0]));
  const before=bodies[i-1].input.map(text),now=bodies[i].input.map(text);
  assert.deepEqual(now.slice(0,before.length),before,'round '+(i+1)+' extends round '+i);
 }
});
