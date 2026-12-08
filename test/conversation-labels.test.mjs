import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MainService} from '../src/runtime/main/main-service.ts';
import {parseLabel,localConversationNamer} from '../src/runtime/main/conversation-namer.ts';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'mira-labels-')),options={inboxFile:join(dir,'inbox.sqlite'),openWork:()=>{throw Error('must not open model');}};
  let service=new MainService(options);t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,get service(){return service;},async reopen(){await service.close();service=new MainService(options);}};
}
function turn(service,chat,id,message,answer='好的，我整理如下。'){
  const item=service.inbox.submit({conversationId:chat.id,clientRequestId:id,binding:{workId:chat.workId,revision:1},message});
  const claim=service.inbox.claimNext('qualification');service.inbox.settle(claim,{state:'answered',message:answer,evidence:[]});return item;
}

test('the model label replaces the first-sentence title, adds a topic, and survives a reopen',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1');
  turn(f.service,chat,'r1','嗨 Mira，可以幫我看一下海報的排版嗎？','標題太小，建議放大。');
  const seen=[];
  f.service.attachNamer(async input=>{seen.push(input);return {title:'畢業專題海報排版修改',topic:'畢業專題'};});
  await f.service.labelConversations();
  assert.deepEqual(seen,[{first:'嗨 Mira，可以幫我看一下海報的排版嗎？',reply:'標題太小，建議放大。'}]);
  await f.reopen();
  const saved=f.service.inbox.conversation(chat.id);
  assert.equal(saved.title,'畢業專題海報排版修改');assert.equal(saved.topic,'畢業專題');
  assert.equal(f.service.inbox.unlabeledConversations().length,0);
});

test('a title the owner typed is kept; only the topic is added',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1');
  turn(f.service,chat,'r1','幫我排這週的讀書計畫');
  f.service.inbox.renameConversation(chat.id,'期中考衝刺',f.service.inbox.conversation(chat.id).title);
  f.service.attachNamer(async()=>({title:'這週讀書計畫安排',topic:'課業'}));
  await f.service.labelConversations();
  const saved=f.service.inbox.conversation(chat.id);assert.equal(saved.title,'期中考衝刺');assert.equal(saved.topic,'課業');
});

test('a rename made while the model was answering wins',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1');
  turn(f.service,chat,'r1','幫我排這週的讀書計畫');
  f.service.attachNamer(async()=>{f.service.inbox.renameConversation(chat.id,'我自己取的',f.service.inbox.conversation(chat.id).title);return {title:'模型取的',topic:'課業'};});
  await f.service.labelConversations();
  assert.equal(f.service.inbox.conversation(chat.id).title,'我自己取的');
});

test('an unreachable model leaves titles alone and is tried again after the next reply; an unusable answer is skipped',async t=>{
  const f=fixture(t),a=f.service.createConversation('a'),b=f.service.createConversation('b');
  turn(f.service,a,'r1','第一段對話的問題');turn(f.service,b,'r2','第二段對話的問題');
  let calls=0;f.service.attachNamer(async()=>{calls++;throw Error('connection refused');});
  await f.service.labelConversations();assert.equal(calls,1);assert.equal(f.service.inbox.unlabeledConversations().length,2);
  f.service.attachNamer(async({first})=>first.startsWith('第二')?null:{title:'第一段的標題',topic:'測試'});
  await f.service.labelConversations();
  assert.equal(f.service.inbox.conversation(a.id).title,'第一段的標題');assert.equal(f.service.inbox.conversation(b.id).topic,undefined);
});

test('a conversation with no answer yet is not labelled',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1');
  f.service.inbox.submit({conversationId:chat.id,clientRequestId:'r1',binding:{workId:chat.workId,revision:1},message:'還沒回覆'});
  assert.equal(f.service.inbox.unlabeledConversations().length,0);
});

test('labels are parsed strictly: JSON only, short title and topic',()=>{
  assert.deepEqual(parseLabel('{"title":"整理週三會議紀錄","topic":"工作"}'),{title:'整理週三會議紀錄',topic:'工作'});
  assert.deepEqual(parseLabel('好的：\n```json\n{"title":"「海報排版」","topic":"專題"}\n```'),{title:'海報排版',topic:'專題'});
  assert.equal(parseLabel('{"title":"'+'很'.repeat(30)+'","topic":"x"}'),null);
  assert.equal(parseLabel('{"title":"a"}'),null);
  assert.equal(parseLabel('沒有 JSON'),null);
});

test('the namer only talks to a loopback endpoint and sends the local key',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'mira-namer-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=join(dir,'key.txt');writeFileSync(key,'local-test-key\n');
  assert.throws(()=>localConversationNamer({baseUrl:'https://api.example.com/v1',model:'m',apiKeyFile:key}),/must-be-local/);
  let request;
  const namer=localConversationNamer({baseUrl:'http://127.0.0.1:18020/v1',model:'qwen',apiKeyFile:key,fetch:async(url,init)=>{
    request={url,init,body:JSON.parse(init.body)};
    return new Response(JSON.stringify({choices:[{message:{content:'{"title":"海報排版","topic":"專題"}'}}]}),{status:200});}});
  assert.deepEqual(await namer({first:'看海報',reply:'好'}),{title:'海報排版',topic:'專題'});
  assert.equal(request.url,'http://127.0.0.1:18020/v1/chat/completions');
  assert.equal(request.init.headers.authorization,'Bearer local-test-key');
  assert.equal(request.body.chat_template_kwargs.enable_thinking,false);
  const down=localConversationNamer({baseUrl:'http://127.0.0.1:18020/v1',model:'qwen',apiKeyFile:key,fetch:async()=>new Response('',{status:503})});
  await assert.rejects(down({first:'x',reply:'y'}),/unavailable/);
});

test('titles cut from the first message by older versions count as automatic and are replaced',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1'),first='台灣是一個主權獨立的國家嗎？請區分實際治理、各方主張與國際承認，簡潔回答。';
  turn(f.service,chat,'r1',first);
  f.service.inbox.renameConversation(chat.id,first.slice(0,30)+'…',f.service.inbox.conversation(chat.id).title);
  f.service.attachNamer(async()=>({title:'台灣主權地位的三種說法',topic:'兩岸關係'}));
  await f.service.labelConversations();
  assert.equal(f.service.inbox.conversation(chat.id).title,'台灣主權地位的三種說法');
});

test('a label stored without its title is asked again after a restart while the title is still automatic',async t=>{
  const f=fixture(t),chat=f.service.createConversation('c1'),first='請替我製作一張可日用的操作卡，交付到 documents 資料夾';
  turn(f.service,chat,'r1',first);
  const auto=f.service.inbox.conversation(chat.id).title;
  // What the first build of this feature stored: the topic, with the old title kept.
  f.service.inbox.labelConversation(chat.id,{expectedTitle:auto,title:auto,topic:'Mira 開發',replace:false});
  await f.reopen();
  f.service.attachNamer(async()=>({title:'日用操作卡製作',topic:'Mira 開發'}));
  await f.service.labelConversations();
  assert.equal(f.service.inbox.conversation(chat.id).title,'日用操作卡製作');
  let asked=0;f.service.attachNamer(async()=>{asked++;return {title:'x',topic:'y'};});
  await f.service.labelConversations();assert.equal(asked,0,'a labelled conversation is not asked again');
});
