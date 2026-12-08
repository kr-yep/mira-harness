// Owner switches per conversation (2026-11-26): default off, new conversations inherit the latest choice, branches keep
// their source's, and the setting survives a reopen.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {ServiceInbox} from '../src/runtime/main/service-inbox.ts';

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'mira-modes-inbox-')),file=join(root,'service.sqlite');
  let inbox=new ServiceInbox(file);
  t.after(()=>{inbox.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-modes-inbox-'));rmSync(root,{recursive:true,force:true});});
  return {get inbox(){return inbox;},reopen(){inbox.close();inbox=new ServiceInbox(file);}};
}

test('modes default off, persist, and new conversations inherit the latest choice',t=>{
  const f=setup(t),first=f.inbox.createConversation('first');
  assert.deepEqual(f.inbox.modes(first.id),{privacy:false,discussion:false});
  assert.deepEqual(f.inbox.modesForWork(first.workId),{privacy:false,discussion:false});
  assert.deepEqual(f.inbox.setConversationModes(first.id,{privacy:true,discussion:false}),{conversationId:first.id,privacy:true,discussion:false});
  f.reopen();
  assert.deepEqual(f.inbox.modesForWork(first.workId),{privacy:true,discussion:false});
  const second=f.inbox.createConversation('second');
  assert.deepEqual(f.inbox.modes(second.id),{privacy:true,discussion:false},'inherits the last setting');
  f.inbox.setConversationModes(second.id,{privacy:false,discussion:true});
  assert.deepEqual(f.inbox.modes(first.id),{privacy:true,discussion:false},'other conversations keep their own');
  assert.deepEqual(f.inbox.modes(f.inbox.createConversation('third').id),{privacy:false,discussion:true});
  // Replaying a creation request returns the same conversation and does not reset its modes.
  f.inbox.setConversationModes(first.id,{privacy:true,discussion:true});
  assert.equal(f.inbox.createConversation('first').id,first.id);
  assert.deepEqual(f.inbox.modes(first.id),{privacy:true,discussion:true});
});

test('invalid mode input and unknown conversations are refused',t=>{
  const f=setup(t),chat=f.inbox.createConversation('one');
  assert.throws(()=>f.inbox.setConversationModes(chat.id,{privacy:'yes',discussion:false}),/invalid-conversation-modes/);
  assert.throws(()=>f.inbox.setConversationModes(chat.id,{}),/invalid-conversation-modes/);
  assert.throws(()=>f.inbox.setConversationModes(chat.id,{privacy:true,extra:1}),/invalid-conversation-modes/);
  // One switch at a time leaves the other as stored (a stale page cannot write it back).
  f.inbox.setConversationModes(chat.id,{discussion:true});
  assert.deepEqual(f.inbox.setConversationModes(chat.id,{privacy:true}),{conversationId:chat.id,privacy:true,discussion:true});
  assert.throws(()=>f.inbox.setConversationModes('00000000-0000-4000-8000-000000000000',{privacy:true,discussion:true}));
});

test('a branch keeps its source conversation modes',t=>{
  const f=setup(t),source=f.inbox.createConversation('source');
  f.inbox.setConversationModes(source.id,{privacy:true,discussion:true});
  const item=f.inbox.submit({conversationId:source.id,clientRequestId:'q',binding:{workId:source.workId,revision:1},message:'question'});
  const claim=f.inbox.claimNext('test');f.inbox.settle(claim,{state:'answered',message:'answer',evidence:[]});
  // A later conversation with other modes must not leak into the branch.
  const other=f.inbox.createConversation('other');f.inbox.setConversationModes(other.id,{privacy:false,discussion:false});
  const branch=f.inbox.createBranch('branch',source.id,item.id,[item.id]);
  assert.deepEqual(f.inbox.modes(branch.conversationId),{privacy:true,discussion:true});
  // Copying an old choice into a branch does not make it the latest: new conversations still inherit 'other'.
  assert.deepEqual(f.inbox.modes(f.inbox.createConversation('after-branch').id),{privacy:false,discussion:false});
});

// Review fixes 2026-11-26 (Sol cross-family review): P2/D1 routed requests kept their modes off; D7 same-millisecond switches.
test('a request routed to a project keeps the source modes without becoming the latest choice',t=>{
  const f=setup(t),source=f.inbox.createConversation('source');
  f.inbox.setConversationModes(source.id,{privacy:true,discussion:true});
  f.inbox.setConversationModes(f.inbox.createConversation('later').id,{privacy:false,discussion:false});
  f.inbox.submit({conversationId:source.id,clientRequestId:'one',binding:{workId:source.workId,revision:1},message:'route me'});
  const routed=f.inbox.settleProjectRoute(f.inbox.claimNext('test-executor'),{id:'notes',profileHash:'a'.repeat(64)});
  assert.deepEqual(f.inbox.modes(f.inbox.get(routed.target.id).conversationId),{privacy:true,discussion:true});
  assert.deepEqual(f.inbox.modes(f.inbox.createConversation('next').id),{privacy:false,discussion:false},'latest choice unchanged');
});
test('the last switch wins inheritance even when switches land in the same millisecond',t=>{
  const f=setup(t),a=f.inbox.createConversation('a'),b=f.inbox.createConversation('b');
  for(let i=0;i<50;i++){f.inbox.setConversationModes(a.id,{privacy:true,discussion:false});f.inbox.setConversationModes(b.id,{privacy:false,discussion:true});}
  assert.deepEqual(f.inbox.modes(f.inbox.createConversation('c').id),{privacy:false,discussion:true});
  f.inbox.setConversationModes(a.id,{privacy:true,discussion:true});
  assert.deepEqual(f.inbox.modes(f.inbox.createConversation('d').id),{privacy:true,discussion:true});
});
