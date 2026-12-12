import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {normalizeContext} from '@earendil-works/pi-ai';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';
import {localContextBudget,localGenerationSelection,assertLocalContextBudget} from '../src/runtime/providers/local-context-budget.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {LocalWorker} from '../src/runtime/delegation/local-worker.ts';
import {projectPressureContext,readDurableToolOutput} from '../src/runtime/context/context-projection.ts';

const profile={model:'Qwen3.8-27B',contextWindow:98304,maxTokens:98304,reasoning:'xhigh',sampling:'qwen3.8-official-v1',
 generation:{mode:'adaptive',minOutputTokens:16384}};
const context={messages:[{role:'user',content:'Keep complete original evidence',timestamp:1}]};
const send=(res,value)=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(value));};
const response=(name,args={},thinking)=>name===undefined?({model:profile.model,
 usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{finish_reason:'stop',message:{role:'assistant',content:'Checked'}}]}):({model:profile.model,
 usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,
 ...(thinking?{reasoning_content:thinking}:{}),tool_calls:[{id:'tool-'+name,type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]});
async function fixture(t,{tokens=52484,handler}={}){
 const packets=[];let lastRender,main;
 const server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(chunk);const p={url:req.url,body:JSON.parse(Buffer.concat(chunks).toString())};packets.push(p);
  if(p.url==='/apply-template'){lastRender=p.body;return send(res,{prompt:JSON.stringify(p.body.messages)});}
  if(p.url==='/tokenize')return send(res,{tokens:Array(typeof tokens==='function'?tokens(lastRender):tokens).fill(1)});
  if(p.url==='/v1/chat/completions')return handler?handler(p,res):send(res,response());
  res.writeHead(404);res.end();
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 const directory=mkdtempSync(join(tmpdir(),'mira-adaptive-'));
 const connection=localMainConnection({...profile,baseUrl:`http://127.0.0.1:${server.address().port}/v1`});
 const options={directory,workId:'adaptive',models:connection.models,authorize:connection.authorize,sources:[],thinking:'xhigh',
  localContextCounter:connection.localContextCounter,connectionProfile:connection.configIdentity,
  grant:{id:'adaptive',provider:'local-openai',model:profile.model,maxCalls:8,expiresAt:Date.now()+60000}};
 t.after(async()=>{await main?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});});
 return {packets,options,connection,get main(){return main;},async open(overrides={}){main=await openMain({...options,...overrides});},
  async close(){await main?.close();main=undefined;},read(key){const db=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});try{
   const row=db.prepare('SELECT value FROM state WHERE key=?').get(key);return row?JSON.parse(row.value):undefined;
  }finally{db.close();}}};
}
test('adaptive arithmetic validates policy and static canonical identity remains unchanged',()=>{
 const id='a'.repeat(64),budget=localContextBudget(98304,49152,id,16384);assert.equal(budget.hardInputCap,80896);
 for(const [input,output]of [[11050,49152],[52484,44796],[65302,31978],[80896,16384]]){
  const choice=localGenerationSelection(budget,input);assert.equal(choice.selectedOutputTokens,output);assert(input+output+1024<=98304);
 }
 assert.equal(localGenerationSelection(localContextBudget(98304,98304,id,16384),11050).selectedOutputTokens,86230);
 const legacy=localContextBudget(98304,49152,id);assert(!Object.hasOwn(legacy,'policy'));assert.equal(legacy.hardInputCap,48128);
 assert.equal(localGenerationSelection(legacy,11050).reason,'static');assert.throws(()=>localGenerationSelection(budget,80897),/capacity/);
 for(const bad of [0,-1,1.5,NaN,Infinity])assert.throws(()=>localGenerationSelection(budget,bad),/invalid/);
 for(const floor of [null,0,-1,1.5,NaN,49153])assert.throws(()=>localContextBudget(98304,49152,id,floor),/invalid/);
 for(const policy of [undefined,null,{},[],{mode:'adaptive',minOutputTokens:0},{mode:'adaptive',minOutputTokens:16384,extra:1}])
  assert.throws(()=>assertLocalContextBudget({...budget,policy}),/invalid/);
 assertLocalContextBudget({...budget,policy:{minOutputTokens:16384,mode:'adaptive'}});assert(Object.isFrozen(budget.policy));
});
test('real Main records measured allocation, transmits the final counted body and fences changed profiles',async t=>{
 const f=await fixture(t);await f.open();assert.equal((await f.main.run('work','Complete this task')).state,'answered');
 const posts=f.packets.filter(p=>p.url==='/v1/chat/completions'),counts=f.packets.filter(p=>p.url==='/apply-template');
 assert.equal(posts.length,1);assert.equal(posts[0].body.max_tokens,44796);assert.deepEqual(counts.at(-1).body,posts[0].body);
 assert.equal(counts[0].body.max_tokens,98304);assert.equal(posts[0].body.reasoning_effort,'xhigh');
 const selection=f.read('local-generation:'+f.main.status().calls[0].id);assert.equal(selection.inputTokens,52484);
 assert.equal(selection.selectedOutputTokens,44796);assert.equal(selection.reason,'context-limited');assert.deepEqual(selection.binding,{workId:'adaptive',revision:1});
 const before=f.packets.length;await f.close();await f.open();await f.main.run('work','Complete this task');assert.equal(f.packets.length,before);
 await f.close();const changed=localMainConnection({...f.connection.config,generation:{mode:'adaptive',minOutputTokens:16385}});
 assert.equal(f.packets.length,before);
});
test('generation allocation tracks growing complete thinking and tool history',async t=>{
 let posted=0;const f=await fixture(t,{tokens:p=>p.messages.some(m=>m.role==='assistant')?65302:52484,
  handler:(_p,res)=>send(res,++posted===1?response('read_resources',{},'synthetic retained state'):response())});
 await f.open();assert.equal((await f.main.run('history','Finish the same work')).state,'answered');
 const posts=f.packets.filter(p=>p.url==='/v1/chat/completions');assert.deepEqual(posts.map(p=>p.body.max_tokens),[44796,31978]);
 assert(posts[1].body.messages.some(m=>m.reasoning_content==='synthetic retained state'));
 assert(posts[1].body.messages.some(m=>m.role==='tool'));assert(posts[1].body.chat_template_kwargs.preserve_thinking);
 for(const [i,call]of f.main.status().calls.entries())assert.equal(f.read('local-generation:'+call.id).inputTokens,[52484,65302][i]);
});
test('over-cap fails before reservation and inference; unknown response remains counted with zero resend',async t=>{
 const blocked=await fixture(t,{tokens:80897});await blocked.open();assert.equal((await blocked.main.run('over','Complete evidence')).state,'blocked');
 assert.equal(blocked.main.status().calls.length,0);assert.equal(blocked.packets.filter(p=>p.url==='/v1/chat/completions').length,0);
 const unknown=await fixture(t,{handler:(_p,res)=>send(res,{model:profile.model,choices:[]})});await unknown.open();
 assert.equal((await unknown.main.run('unknown','Keep unknown')).state,'blocked');assert.equal(unknown.main.status().calls[0].state,'reconciled-sent-unknown');
 const before=unknown.packets.length;await unknown.close();await unknown.open();await unknown.main.run('unknown','Keep unknown');assert.equal(unknown.packets.length,before);
});
test('direct adapter chooses only available output; caller override and adaptive worker are rejected',async t=>{
 const f=await fixture(t),model=f.connection.models.getModel('local-openai',profile.model);
 const infer=maxTokens=>f.connection.models.completeSimple(model,normalizeContext(context),{reasoning:'xhigh',...(maxTokens!==undefined?{maxTokens}:{})});
 for(const max of [98305,16383,20000])assert.equal((await infer(max)).stopReason,'error');
 assert.equal(f.packets.filter(p=>p.url==='/v1/chat/completions').length,0);assert.equal((await infer()).stopReason,'stop');
 const post=f.packets.filter(p=>p.url==='/v1/chat/completions').at(-1);assert.equal(post.body.max_tokens,44796);
 assert.deepEqual(f.packets.filter(p=>p.url==='/apply-template').at(-1).body,post.body);
 assert.throws(()=>new LocalWorker('unused',{}, {},()=>true,f.connection),/adaptive-local-worker-unsupported/);
 for(const config of [{...profile,reasoning:'none'},{...profile,sampling:undefined},{...profile,contextWindow:98305},
  {...profile,generation:{mode:'adaptive',minOutputTokens:16384,extra:1}}])
  assert.throws(()=>localMainConnection({...config,baseUrl:f.connection.config.baseUrl}),/profile/);
});

test('adaptive selection uses selected projection, preserves originals and counts final tool choice',async t=>{
 const messages=['a','b','c','d'].flatMap(id=>[{role:'assistant',content:[{type:'toolCall',id,name:'read_files',arguments:{paths:['code']}}],timestamp:1},
  {role:'toolResult',toolCallId:id,toolName:'read_files',content:[{type:'text',text:('BODY_'+id).repeat(1000)}],timestamp:2,isError:false}]);
 const original=structuredClone(messages),budget=localContextBudget(98304,98304,'a'.repeat(64),16384);let measured=0;
 const projected=await projectPressureContext('adaptive-history',messages,{budget,count:async()=>++measured===1?90000:45000});
 assert.equal(projected.stats.pressure.fullInputTokens,90000);assert.equal(projected.stats.capacity.inputTokens,45000);
 assert.equal(projected.stats.pressure.selectedProjection,'recent3');
 assert.equal(localGenerationSelection(budget,projected.stats.capacity.inputTokens).selectedOutputTokens,52280);assert.deepEqual(messages,original);
 const ref=JSON.parse(projected.messages[1].content[0].text).ref;
 assert.equal(readDurableToolOutput('adaptive-history',messages,{ref,limit:8000}).text,messages[1].content[0].text);
 const f=await fixture(t,{handler:(_p,res)=>send(res,{model:profile.model,usage:{prompt_tokens:100,completion_tokens:12,total_tokens:112},
  choices:[{finish_reason:'stop',message:{role:'assistant',content:'Done'}}]})});
 const model=f.connection.models.getModel('local-openai',profile.model);
 assert.equal((await f.connection.models.completeSimple(model,normalizeContext(context),{reasoning:'xhigh',toolChoice:'none'})).stopReason,'stop');
 const post=f.packets.filter(p=>p.url==='/v1/chat/completions').at(-1);assert.equal(post.body.tool_choice,'none');
 assert.deepEqual(f.packets.filter(p=>p.url==='/apply-template').at(-1).body,post.body);
});
