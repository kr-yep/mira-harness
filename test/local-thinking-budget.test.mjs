import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {normalizeContext} from '@earendil-works/pi-ai';
import {localThinkingSelection,validateLocalThinkingBudget} from '../src/runtime/providers/local-thinking-budget.ts';
import {localMainConnection,localMainPacket,localMainGenerationAllocation} from '../src/runtime/providers/local-main-connection.ts';

const policy={mode:'qwen3.8-adaptive-v1',thinkingRatio:0.5,maxThinkingTokens:40000,minVisibleTokens:8192};
const profile={baseUrl:'http://127.0.0.1:8818/v1',model:'Qwen3.8-27B',contextWindow:98304,maxTokens:98304,
  reasoning:'xhigh',sampling:'qwen3.8-official-v1',generation:{mode:'adaptive',minOutputTokens:16384},thinkingBudget:policy};
const context={messages:[{role:'user',content:'Produce useful edits',timestamp:1}]};
const send=(res,value)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const response=(finish='stop',extra={})=>({model:profile.model,usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120},
 choices:[{finish_reason:finish,message:{role:'assistant',content:'Useful output',reasoning_content:'Retained thought'}}],...extra});
async function fixture(t,{tokens=52484,reply=response(),changedCount=false}={}){
 const packets=[];let renders=0;
 const server=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(chunk);
  const packet={url:req.url,body:JSON.parse(Buffer.concat(chunks).toString())};packets.push(packet);
  if(req.url==='/apply-template'){renders++;return send(res,{prompt:JSON.stringify(packet.body)});}
  if(req.url==='/tokenize')return send(res,{tokens:Array(tokens+(changedCount&&renders>1?1:0)).fill(1)});
  send(res,reply);
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  if(process.env.MIRA_LOCAL_TEST_EVIDENCE){mkdirSync(process.env.MIRA_LOCAL_TEST_EVIDENCE,{recursive:true});
   writeFileSync(`${process.env.MIRA_LOCAL_TEST_EVIDENCE}/thinking-${t.name.replace(/[^a-z0-9]+/gi,'-')}.json`,JSON.stringify(packets,null,2)+'\n');}});
 const connection=localMainConnection({...profile,baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
 const model=connection.models.getModel('local-openai',profile.model);
 return {connection,packets,infer:options=>connection.models.completeSimple(model,normalizeContext(context),{reasoning:'xhigh',...options})};
}

test('thinking allocation varies with total capacity, ceiling and useful visible floor without double counting',()=>{
 for(const [input,total,thinking] of [[11050,86230,40000],[52484,44796,22398],[65302,31978,15989],[80896,16384,8192]]){
  const allocation=localMainGenerationAllocation(profile,input);assert.equal(allocation.selectedOutputTokens,total);
  assert.equal(allocation.thinking.reasoningBudgetTokens,thinking);assert.equal(allocation.thinking.visibleOutputTokens,total-thinking);
  assert(input+thinking+allocation.thinking.visibleOutputTokens+allocation.templateSafetyTokens<=98304);
  assert(allocation.thinking.visibleOutputTokens>=policy.minVisibleTokens);assert(Object.isFrozen(allocation.thinking));
 }
 assert.equal(localThinkingSelection({...policy,thinkingRatio:0.9},16384).reasoningBudgetTokens,8192);
 assert.equal(localThinkingSelection({...policy,maxThinkingTokens:1000},16384).reasoningBudgetTokens,1000);
 assert.throws(()=>localMainGenerationAllocation(profile,80897),/capacity/);
 for(const total of [0,-1,1.5,NaN,Infinity,98305,8192])assert.throws(()=>localThinkingSelection(policy,total),/invalid/);
});

test('strict policy validation, canonical identities and omitted option preserve legacy bytes',()=>{
 const {thinkingBudget,...old}=profile,legacy=localMainConnection(old),selected=localMainConnection(profile);
 assert.equal(localMainConnection({...old,thinkingBudget:undefined}).configIdentity,legacy.configIdentity);
 assert.notEqual(selected.configIdentity,legacy.configIdentity);
 assert.equal(localMainConnection({...old,thinkingBudget:{minVisibleTokens:8192,maxThinkingTokens:40000,thinkingRatio:0.5,mode:policy.mode}}).configIdentity,selected.configIdentity);
 for(const changes of [{thinkingRatio:0},{thinkingRatio:1},{thinkingRatio:NaN},{thinkingRatio:'0.5'},
  {maxThinkingTokens:0},{maxThinkingTokens:1.5},{maxThinkingTokens:98305},{minVisibleTokens:0},{minVisibleTokens:16384},
  {mode:'adaptive'},{extra:true}])assert.throws(()=>validateLocalThinkingBudget({...policy,...changes},16384),/invalid/);
 for(const thinkingBudget of [null,{},[],{...policy,thinkingRatio:1e-20}])assert.throws(()=>localMainConnection({...profile,thinkingBudget}),/invalid/);
 for(const changes of [{generation:undefined},{reasoning:'none'},{sampling:undefined},{model:'other'},{contextWindow:98305}])
  assert.throws(()=>localMainConnection({...profile,...changes}),/invalid/);
 for(const key of ['thinkingRatio','maxThinkingTokens','minVisibleTokens'])
  assert.notEqual(localMainConnection({...profile,thinkingBudget:{...policy,[key]:policy[key]+(key==='thinkingRatio'?0.01:1)}}).configIdentity,selected.configIdentity);
 const base={model:'Qwen3.8-27B',contextWindow:4096,maxTokens:256,reasoning:'none',baseUrl:old.baseUrl};
 const c=localMainConnection(base);assert.equal(c.configIdentity,'3316a32e84d70c0271d0519b22dbbdc3e1106ad05988263b8d931c3d29999370');
 const packet=localMainPacket(legacy.config,normalizeContext(context),{reasoning:'xhigh'});
 assert(!Object.hasOwn(packet,'reasoning_budget_tokens'));assert.equal(JSON.stringify(packet),JSON.stringify(localMainPacket(localMainConnection({...old,thinkingBudget:undefined}).config,normalizeContext(context),{reasoning:'xhigh'})));
 assert.equal(createHash('sha256').update(JSON.stringify(legacy.config)).digest('hex'),legacy.configIdentity);
});

test('actual loopback counting and completion use the final derived body and preserve thinking',async t=>{
 const f=await fixture(t);assert.equal(await f.connection.localContextCounter.count(context,44796),52484);
 assert.equal(f.packets[0].body.reasoning_budget_tokens,22398);
 const result=await f.infer();assert.equal(result.stopReason,'stop',result.errorMessage);assert.equal(result.content[0].thinking,'Retained thought');
 const posts=f.packets.filter(p=>p.url==='/v1/chat/completions'),counts=f.packets.filter(p=>p.url==='/apply-template');
 assert.equal(posts.length,1);assert.deepEqual(counts.at(-1).body,posts[0].body);
 assert.equal(posts[0].body.max_tokens,44796);assert.equal(posts[0].body.reasoning_budget_tokens,22398);
 assert.equal(counts[1].body.max_tokens,98304);assert.equal(counts[1].body.reasoning_budget_tokens,40000);
 assert.deepEqual(posts[0].body.chat_template_kwargs,{enable_thinking:true,preserve_thinking:true});assert.equal(posts[0].body.reasoning_effort,'xhigh');
});

test('arbitrary caller budgets and lowered effort send no inference; final count mismatch fails closed',async t=>{
 const f=await fixture(t);
 for(const options of [{reasoning_budget_tokens:1},{thinking_budget_tokens:2},{thinkingBudget:policy},{reasoning:'medium'},{maxTokens:20000}])
  assert.equal((await f.infer(options)).stopReason,'error');
 assert.equal(f.packets.filter(p=>p.url==='/v1/chat/completions').length,0);
 const mismatch=await fixture(t,{changedCount:true});const result=await mismatch.infer();
 assert.match(result.errorMessage,/usage-unconfirmed.*template-count-mismatch/);assert.equal(mismatch.packets.filter(p=>p.url==='/v1/chat/completions').length,0);
});

for(const [name,reply,stop] of [['length',response('length'),'length'],['unknown usage',response('stop',{usage:undefined}),'error'],
 ['malformed JSON tool',response('tool_calls',{choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,
  tool_calls:[{id:'bad',type:'function',function:{name:'edit',arguments:'{"partial":'}}]}}]}),'error'],
 ['unknown finish',response('unexpected'),'error'],['over generation limit',response('stop',{usage:{prompt_tokens:100,completion_tokens:44797,total_tokens:44897}}),'error']])
 test(name+' never repeats inference or executes partial tool calls',async t=>{
  const f=await fixture(t,{reply});const result=await f.infer();assert.equal(result.stopReason,stop,result.errorMessage);
  assert.equal(f.packets.filter(p=>p.url==='/v1/chat/completions').length,1);
  assert(!result.content.some(item=>item.type==='toolCall'));if(stop==='error')assert.match(result.errorMessage,/usage-unconfirmed/);
 });
