import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {requestContextShape} from '../src/runtime/main/request-context-shape.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';

test('context metadata counts Unicode, large arguments and media without retaining private content',()=>{
  const secret='PRIVATE-CONTENT-DO-NOT-LOG',context={systemPrompt:secret,messages:[
    {role:'user',content:[{type:'text',text:'繁體中文'+secret},{type:'image',data:secret,mimeType:'image/png'}],timestamp:1},
    {role:'assistant',content:[{type:'thinking',thinking:secret},{type:'toolCall',id:'call',name:'tool',arguments:{draft:secret.repeat(100)}}],timestamp:2},
    {role:'toolResult',toolCallId:'call',toolName:'tool',content:[{type:'text',text:secret.repeat(1000)}],isError:false,timestamp:3}]};
  const before=JSON.stringify(context),shape=requestContextShape(context);
  assert.equal(shape.contextJsonBytes,Buffer.byteLength(before));assert.equal(shape.messageCount,3);
  assert.equal(shape.roles.user.textBytes,Buffer.byteLength('繁體中文'+secret));assert.equal(shape.roles.user.imageBlocks,1);
  assert.equal(shape.roles.assistant.thinkingBytes,Buffer.byteLength(secret));assert.equal(shape.roles.assistant.toolCalls,1);
  assert.equal(shape.roles.assistant.argumentBytes,Buffer.byteLength(JSON.stringify({draft:secret.repeat(100)})));
  assert.ok(shape.roles.toolResult.jsonBytes>shape.roles.user.jsonBytes);assert.ok(!JSON.stringify(shape).includes(secret));
  assert.equal(JSON.stringify(context),before);assert.match(shape.contextHash,/^[a-f0-9]{64}$/);
});

test('prepared request observation correlates with original receipt, survives reopen and adds no replay send',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'mira-context-shape-'));
  const faux=fauxProvider({tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const grant={id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:2};
  const authority=new WorkAuthority(join(directory,'work.sqlite'));authority.create('work');authority.bind('conversation',{workId:'work',revision:1});
  let journal=new MainJournal(join(directory,'main.sqlite'),grant),auth=0,sends=0;
  const prepared={messages:[{role:'user',content:'PREPARED-PRIVATE',timestamp:1}]};
  const model=models.getModel('faux','faux-1');
  const guarded=()=>journal.guard(models,authority,'conversation',()=> 'request-one',async()=>{auth++;return {apiKey:'AUTH-PRIVATE'};},undefined,
    ()=>({context:prepared}));
  faux.setResponses([context=>{sends++;assert.equal(context.messages[0].content,'PREPARED-PRIVATE');return fauxAssistantMessage('Done.');}]);
  try{
    await guarded().completeSimple(model,{messages:[{role:'user',content:'UNPREPARED-PRIVATE',timestamp:1}]});
    const receipt=journal.get('call-context-shape:request-one');assert.deepEqual(receipt,requestContextShape(prepared));
    assert.ok(!JSON.stringify(receipt).includes('PRIVATE'));assert.equal(journal.calls()[0].state,'completed');
    journal.close();journal=new MainJournal(join(directory,'main.sqlite'),grant);
    await guarded().completeSimple(model,{messages:[]});
    assert.deepEqual(journal.get('call-context-shape:request-one'),receipt);assert.equal(auth,1);assert.equal(sends,1);assert.equal(journal.calls().length,1);
  }finally{journal.close();authority.close();rmSync(directory,{recursive:true,force:true});}
});

test('real Main SDK records offered schemas and preserves zero-effect outcome replay',async()=>{
  const directory=mkdtempSync(join(tmpdir(),'mira-main-shape-'));
  const faux=fauxProvider({tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const options={directory,workId:'work',sources:[],models,authorize:async()=>({apiKey:'SECRET-AUTH'}),
    grant:{id:'main',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:3}};
  const read=()=>{const db=new DatabaseSync(join(directory,'main.sqlite'),{readOnly:true});
    try{return db.prepare("SELECT key,value FROM state WHERE key LIKE 'call-context-shape:%' ORDER BY key").all();}finally{db.close();}};
  faux.setResponses([fauxAssistantMessage('Done.')]);
  let main=await openMain(options);
  try{
    assert.equal((await main.run('one','SECRET-OWNER-TASK')).state,'answered');
    const rows=read();assert.equal(rows.length,1);const shape=JSON.parse(rows[0].value);
    assert.ok(shape.tools.count>3,'Main gets its full tool list');assert.ok(shape.tools.jsonBytes>100);assert.ok(shape.roles.user.messages>0);
    assert.ok(!JSON.stringify(rows).includes('SECRET'));assert.equal(faux.state.callCount,1);
    await main.close();main=await openMain(options);
    assert.equal((await main.run('one','SECRET-OWNER-TASK')).state,'answered');
    assert.deepEqual(read(),rows);assert.equal(faux.state.callCount,1);
  }finally{await main.close();rmSync(directory,{recursive:true,force:true});}
});
