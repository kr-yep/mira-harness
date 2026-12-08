import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';
const a={id:'project-a',profileHash:'a'.repeat(64)},b={id:'project-b',profileHash:'b'.repeat(64)};
function fixture(t){const root=mkdtempSync(join(tmpdir(),'mira-project-binding-')),file=join(root,'inbox.sqlite');
  const handles=[];t.after(()=>{for(const db of handles)db.close();rmSync(root,{recursive:true,force:true});});
  return {file,open:()=>{const db=new ServiceInbox(file);handles.push(db);return db;}};}

test('project identity survives reopen and every lookup, with exact retry semantics and no caller aliasing',t=>{
  const f=fixture(t),db=f.open(),input={...a};const chat=db.createConversation('same',input);
  input.id='changed';chat.project.profileHash='mutated';const expected={...chat,project:a};
  assert.deepEqual(db.conversation(chat.id),expected);assert.deepEqual(db.conversationForWork(chat.workId),expected);
  assert.deepEqual(db.conversations().items,[expected]);db.close();const reopened=f.open();
  assert.deepEqual(reopened.createConversation('same',{...a}),expected);
  for(const project of [undefined,b,{...a,profileHash:b.profileHash}])
    assert.throws(()=>reopened.createConversation('same',project),/conversation-project-conflict/);
  assert.equal(reopened.conversations().items.length,1);
  assert.deepEqual(reopened.registerConversation(chat.id,chat.workId,a),expected);
  assert.throws(()=>reopened.registerConversation(chat.id,chat.workId),/conversation-project-conflict/);
  assert.throws(()=>reopened.registerConversation(chat.id,chat.workId,b),/conversation-project-conflict/);
});

test('legacy and pre-catalog input cannot be silently rebound; new host registrations can bind once',t=>{
  const db=fixture(t).open(),legacy=db.createConversation('old');
  assert.throws(()=>db.createConversation('old',a),/conversation-project-conflict/);
  assert.throws(()=>db.registerConversation(legacy.id,legacy.workId,a),/conversation-project-conflict/);
  db.submit({conversationId:'uncatalogued',clientRequestId:'first',binding:{workId:'legacy-work',revision:1},message:'Keep original scope'});
  assert.throws(()=>db.registerConversation('uncatalogued','legacy-work',a),/conversation-project-conflict/);
  assert.equal(db.registerConversation('uncatalogued','legacy-work').project,undefined);
  const bound=db.registerConversation('host-chat','host-work',a);assert.deepEqual(bound.project,a);
  assert.throws(()=>db.registerConversation('different-chat','host-work',a),/conversation-binding-conflict/);
  assert.throws(()=>db.registerConversation('host-chat','different-work',a),/conversation-binding-conflict/);
});

test('invalid project inputs leave neither retry keys nor conversations behind',t=>{
  const db=fixture(t).open();
  const invalid=[null,[],{},'project-a',{id:'../outside',profileHash:a.profileHash},{id:'ok',profileHash:'A'.repeat(64)},
    {id:'ok',profileHash:'a'.repeat(63)},{id:'ok',profileHash:7},{...a,root:'C:/outside'}];
  for(const project of invalid){assert.throws(()=>db.createConversation('attempt',project),/invalid-conversation-project/);
    assert.throws(()=>db.registerConversation('registered','work',project),/invalid-conversation-project/);}
  assert.equal(db.conversations().items.length,0);assert.deepEqual(db.createConversation('attempt',a).project,a);
});

test('schema 3 upgrade preserves original input, outcome, events, retry key and legacy result shape',t=>{
  const f=fixture(t),db=f.open(),chat=db.createConversation('old');
  const item=db.submit({conversationId:chat.id,clientRequestId:'message',binding:{workId:chat.workId,revision:1},message:'Original private scope'});
  const claim=db.claimNext('executor');db.settle(claim,{state:'answered',message:'Original response',evidence:[]});
  const original=db.get(item.id),events=db.events(chat.id,0),savedChat=db.conversation(chat.id);db.close();
  const raw=new DatabaseSync(f.file);raw.exec('DROP TABLE conversation_projects; PRAGMA user_version=3;');raw.close();
  const upgraded=f.open();assert.deepEqual(upgraded.createConversation('old'),savedChat);
  assert.deepEqual(upgraded.get(item.id),original);assert.deepEqual(upgraded.events(chat.id,0),events);
  assert.equal(Object.hasOwn(upgraded.conversation(chat.id),'project'),false);
  assert.throws(()=>upgraded.createConversation('old',a),/conversation-project-conflict/);
  assert.deepEqual(upgraded.createConversation('new',b).project,b);
});

test('independent processes competing for the same key select exactly one immutable binding',async t=>{
  const f=fixture(t),db=f.open();
  const module=new URL('../src/runtime/main/service-inbox.ts',import.meta.url).href;
  const code=`import {ServiceInbox} from ${JSON.stringify(module)};
    const db=new ServiceInbox(process.argv[1]);
    try { console.log(JSON.stringify({chat:db.createConversation('competing',JSON.parse(process.argv[2]))})); }
    catch(e){ console.log(JSON.stringify({error:e.message})); } finally{db.close();}`;
  const run=project=>promisify(execFile)(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,f.file,JSON.stringify(project)],{windowsHide:true});
  const results=(await Promise.all([run(a),run(b)])).map(r=>JSON.parse(r.stdout));
  assert.equal(results.filter(r=>r.chat).length,1);assert.equal(results.find(r=>r.error).error,'conversation-project-conflict');
  const winner=results.find(r=>r.chat).chat;assert.deepEqual(db.conversations().items,[winner]);
  const second=f.open();assert.deepEqual(second.createConversation('competing',winner.project),winner);
  assert.deepEqual(second.conversationForWork(winner.workId),winner);
});
