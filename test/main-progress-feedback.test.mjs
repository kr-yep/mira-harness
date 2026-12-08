import test from 'node:test';import assert from 'node:assert/strict';
import {createServer} from 'node:http';import {once} from 'node:events';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';import {join,resolve,sep} from 'node:path';import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {localMainConnection} from '../src/runtime/providers/local-main-connection.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {validateProgressFeedback,semanticProgressValue} from '../src/runtime/main/main-progress-feedback.ts';
const policy={mode:'qwen3.8-progress-v1',warningAfter:2};
const send=(r,v)=>{r.writeHead(200,{'content-type':'application/json'});r.end(JSON.stringify(v));};
async function fixture(t,{ids=['missing','missing'],thinking=true,sourceText}={}){
 const packets=[];let active;const server=createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);const body=JSON.parse(Buffer.concat(chunks).toString());packets.push({url:req.url,body});
  if(req.url==='/apply-template')return send(res,{prompt:JSON.stringify(body.messages)});
  if(req.url==='/tokenize')return send(res,{tokens:Array(12000).fill(1)});
  const n=packets.filter(p=>p.url==='/v1/chat/completions').length;
  const tool=n<=ids.length?{name:'read_context',arguments:{id:ids[n-1]}}:null;
  if(!tool)return send(res,{model:'Qwen3.8-27B',usage:{prompt_tokens:12000,completion_tokens:20,total_tokens:12020},choices:[{finish_reason:'stop',message:{role:'assistant',content:'Need the missing source.',reasoning_content:'synthetic thinking'}}]});
  send(res,{model:'Qwen3.8-27B',usage:{prompt_tokens:12000,completion_tokens:20,total_tokens:12020},choices:[{finish_reason:'tool_calls',message:{role:'assistant',content:null,
   reasoning_content:'synthetic thinking',tool_calls:[{id:'call-'+n,type:'function',function:{name:tool.name,arguments:JSON.stringify(tool.arguments)}}]}}]});
 });server.listen(0,'127.0.0.1');await once(server,'listening');
 const directory=mkdtempSync(join(tmpdir(),'mira-progress-main-'));
 if(sourceText!==undefined)writeFileSync(join(directory,'source.txt'),sourceText);
 const connection=localMainConnection({baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'Qwen3.8-27B',contextWindow:98304,maxTokens:98304,
  reasoning:'xhigh',sampling:'qwen3.8-official-v1',generation:{mode:'adaptive',minOutputTokens:16384},
  ...(thinking?{thinkingBudget:{mode:'qwen3.8-adaptive-v1',thinkingRatio:0.5,maxThinkingTokens:16384,minVisibleTokens:8192}}:{})});
 const options={directory,workId:'progress',models:connection.models,authorize:connection.authorize,
  sources:sourceText===undefined?[]:[{id:'text',description:'literal source, not an effect status',path:join(directory,'source.txt')}],thinking:'xhigh',
  connectionProfile:connection.configIdentity,localContextCounter:connection.localContextCounter,mainProgressFeedback:policy,
  grant:{id:'test',provider:'local-openai',model:'Qwen3.8-27B',maxCalls:5,expiresAt:Date.now()+60000}};
 t.after(async()=>{await active?.close();server.closeAllConnections();await new Promise(r=>server.close(r));assert(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-progress-main-'));rmSync(directory,{recursive:true,force:true});});
 return {options,packets,get main(){return active;},async open(overrides={}){active=await openMain({...options,...overrides});},async close(){await active.close();active=undefined;},
  records(prefix){const db=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});try{return db.prepare('SELECT key,value FROM state WHERE key LIKE ? ORDER BY rowid').all(prefix+'%').map(r=>({key:r.key,value:JSON.parse(r.value)}));}finally{db.close();}}};
}
test('real Main warns on unchanged known errors before final packet count, records allocation and replays with no extra inference',async t=>{
 const f=await fixture(t);await f.open();const outcome=await f.main.run('one','Get a source without inventing it.');assert.equal(outcome.state,'answered');
 const posts=f.packets.filter(p=>p.url==='/v1/chat/completions');assert.equal(posts.length,3);
 assert(!JSON.stringify(posts[1].body.messages).includes('<qwen_progress_feedback>'));
 assert(JSON.stringify(posts[2].body.messages).includes('<qwen_progress_feedback>'));
 assert.deepEqual(f.packets.filter(p=>p.url==='/apply-template').at(-1).body,posts[2].body);
 const records=f.records('progress-feedback:progress:1:');assert.equal(records.length,3);assert.equal(records.at(-1).value.warnings.length,1);
 assert.equal(records.at(-1).value.warnings[0].kind,'repeated-error');
 const choice=f.records('local-generation:').at(-1).value;assert.equal(choice.thinkingBudget.reasoningBudgetTokens,posts[2].body.reasoning_budget_tokens);
 assert.equal(choice.thinking,'xhigh');assert.equal(choice.thinkingBudget.reasoningBudgetTokens+choice.thinkingBudget.visibleOutputTokens,choice.selectedOutputTokens);
 const before=f.packets.length;await f.close();await f.open();assert.deepEqual(await f.main.run('one','Get a source without inventing it.'),outcome);assert.equal(f.packets.length,before);
 await f.close();
});
test('different source identifiers with identical error text are distinct observations',async t=>{
 const f=await fixture(t,{ids:['missing-a','missing-b']});await f.open();await f.main.run('one','Find two distinct missing sources.');
 assert(f.records('progress-feedback:progress:1:').every(r=>r.value.warnings.length===0));
 assert(!JSON.stringify(f.packets.filter(p=>p.url==='/v1/chat/completions').at(-1).body.messages).includes('<qwen_progress_feedback>'));
});
test('literal unknown-status words in a known source are not mistaken for unknown execution',async t=>{
 const f=await fixture(t,{ids:['text','text'],sourceText:'Code literals: unconfirmed; sent-unknown; "state":"pending".'});await f.open();
 await f.main.run('one','Read this source faithfully.');const records=f.records('progress-feedback:progress:1:');
 assert.equal(records.at(-1).value.warnings.length,1);assert.equal(records.at(-1).value.warnings[0].kind,'unchanged-observation');
});
test('progress policy rejects malformed or other-model deployment and source content remains meaningful',async t=>{
 for(const p of [null,{},[],{...policy,warningAfter:1},{...policy,extra:true},{...policy,warningAfter:NaN}])assert.throws(()=>validateProgressFeedback(p),/invalid/);
 const f=await fixture(t);await assert.rejects(f.open({grant:{...f.options.grant,provider:'faux',model:'faux-1'}}),/invalid-main-progress-feedback-profile/);
 assert.deepEqual(semanticProgressValue({timestamp:12,id:'receipt',hash:'source',text:'literal unconfirmed code'}),{hash:'source',text:'literal unconfirmed code'});
});
