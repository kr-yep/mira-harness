// Regressions from the review of the ux/personal-mira merge (2026-11-30).
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';

const say=text=>fauxAssistantMessage(text,{stopReason:'stop'});

test('a cloud Main reply that quotes tool-call markup is delivered; only the local server returns unparsed calls as text',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mira-markup-'));
  const faux=fauxProvider({api:'markup',tokensPerSecond:Infinity});faux.setResponses([say('Qwen 的工具呼叫長這樣：`<function=read_file>`，後面接參數。')]);
  const models=createModels();models.setProvider(faux.provider);
  const main=await openMain({directory,workId:'w',models,sources:[],authorize:async()=>({apiKey:'test'}),
    grant:{id:'g',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10}});
  t.after(async()=>{await main.close();rmSync(directory,{recursive:true,force:true});});
  const out=await main.run('one','Qwen 的工具呼叫格式長什麼樣？');
  assert.equal(out.state,'answered');assert.match(out.message,/<function=read_file>/);
});

test('a reply too long for the stored answer is shortened, and the host\'s 記下了 line survives',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-long-reply-'));
  const memory={file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private'],personal:true};
  const note={id:'tea',expectedVersion:0,scope:'user',kind:'preference',title:'喜歡紅茶',statement:'使用者喜歡紅茶',
    conditions:'飲料',topics:[],origin:'user-statement',evidence:'current-request',quote:'我喜歡紅茶',reason:'偏好'};
  const faux=fauxProvider({api:'long-reply',tokensPerSecond:Infinity});
  faux.setResponses([fauxAssistantMessage(fauxToolCall('remember',note),{stopReason:'toolUse'}),say('紅茶'.repeat(12000))]);
  const models=createModels();models.setProvider(faux.provider);
  const main=await openMain({directory:join(root,'state'),workId:'w',models,sources:[],memory,authorize:async()=>({apiKey:'test'}),
    grant:{id:'g',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:10}});
  t.after(async()=>{await main.close();rmSync(root,{recursive:true,force:true});});
  const out=await main.run('one','我喜歡紅茶');
  assert.equal(out.state,'answered');
  assert.ok(Buffer.byteLength(out.message)<=65536,`${Buffer.byteLength(out.message)} bytes`);
  // The reply is cut earlier (with a note that it hit the length limit); the stored answer still fits and keeps the host line.
  assert.match(out.message,/^紅茶紅茶.*\n\n（記下了：喜歡紅茶）$/s);
});

test('recalled personal memory reaches the personal Main but not a Main the conversation is switched to',async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-recall-switch-')),directory=join(root,'state');
  const memory={file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private'],personal:true};
  const store=new ContextMemory(memory.file),now=Date.now();
  const seed=(id,title,statement,at)=>store.write('seed-'+id,{id,expectedVersion:0,scope:'user:owner',kind:'fact',title,statement,conditions:'一般對話',topics:[],
    origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'input:seed',hash:digest(statement),quote:statement},reason:'seed'},memory);
  // An old entry outside the brief (40 newer ones fill it), so it can only arrive through recall.
  seed('old','陽台的薄荷','使用者陽台種了一盆薄荷，夏天要每天澆水，看診在榮總',now-90*86400000);
  for(let i=0;i<40;i++)seed('f'+i,'雜記 '+i,'與主題無關的長段落。'.repeat(20),now-i*1000);
  store.close();
  const faux=fauxProvider({api:'recall-switch',models:[{id:'local-a'},{id:'cloud-b'}],tokensPerSecond:Infinity});
  const models=createModels();models.setProvider(faux.provider);
  const seen=[];const reply=text=>(context,_o,_s,model)=>{seen.push({model:model.id,context:JSON.stringify(context.messages)});return fauxAssistantMessage(text);};
  const open=(id,model,mem)=>openMain({directory,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),...(mem?{memory:mem}:{}),
    grant:{id,provider:'faux',model,expiresAt:Date.now()+60000,maxCalls:10}});
  faux.setResponses([reply('記得要澆水。')]);
  let main=await open('grant-a','local-a',memory);
  assert.equal((await main.run('one','我的薄荷要怎麼照顧？')).state,'answered');await main.close();
  assert.match(seen[0].context,/看診在榮總/,'the personal Main gets the recalled entry');
  faux.setResponses([reply('好')]);
  main=await open('grant-b','cloud-b',undefined);
  t.after(async()=>{await main?.close();rmSync(root,{recursive:true,force:true});});
  assert.equal((await main.run('two','謝謝')).state,'answered');
  // A new revision moves the earlier turns into the work history: still the owner's words only.
  await main.amend();await main.close();main=await open('grant-c','cloud-b',undefined);
  faux.setResponses([(context,_o,_s,model)=>{seen.push({model:model.id,context:JSON.stringify(context)});return fauxAssistantMessage('你問了薄荷。');}]);
  assert.equal((await main.run('three','我上次問了什麼？')).state,'answered');
  assert.deepEqual(seen.map(s=>s.model),['local-a','cloud-b','cloud-b']);
  for(const s of seen.slice(1)){
    assert.doesNotMatch(s.context,/看診在榮總|記憶本裡可能相關的舊紀錄/);
    assert.match(s.context,/我的薄荷要怎麼照顧/,'the owner\'s own words stay in the history');
  }
});
