import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {MainService} from '../src/runtime/main/main-service.ts';

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'mira-catalog-')),options={inboxFile:join(dir,'inbox.sqlite'),openWork:()=>{throw Error('must not open model');}};
 let service=new MainService(options);t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true});});
 return {get service(){return service;},async reopen(){await service.close();service=new MainService(options);}};
}
function turn(service,chat,id,message,answer='ordinary answer',revision=1){
 const item=service.inbox.submit({conversationId:chat.id,clientRequestId:id,binding:{workId:chat.workId,revision},message});
 const claim=service.inbox.claimNext('qualification');assert.equal(claim.request.id,item.id);
 service.inbox.settle(claim,{state:'answered',message:answer,evidence:[]});return item;
}
test('durable pins bring old conversations to page one; keyset pages have no duplicates and trash preserves pin',async t=>{
 const f=fixture(t),chats=Array.from({length:65},(_,i)=>f.service.createConversation('create-'+i));
 f.service.setConversationPinned(chats[0].id,true);f.service.setConversationPinned(chats[2].id,true);await f.reopen();
 const first=await f.service.searchConversations('');assert.deepEqual(first.items.slice(0,2).map(c=>c.id),[chats[2].id,chats[0].id]);
 const second=await f.service.searchConversations('',false,first.nextCursor),third=await f.service.searchConversations('',false,second.nextCursor);
 const ids=[...first.items,...second.items,...third.items].map(c=>c.id);assert.equal(ids.length,65);assert.equal(new Set(ids).size,65);
 f.service.setConversationTrashed(chats[0].id,true);assert.equal((await f.service.searchConversations('')).items.some(c=>c.id===chats[0].id),false);
 assert.equal((await f.service.searchConversations('',true)).items[0].pinned,true);
 f.service.setConversationTrashed(chats[0].id,false);f.service.setConversationPinned(chats[0].id,false);await f.reopen();
 assert.equal(f.service.inbox.conversation(chats[0].id).pinned,undefined);
 assert.throws(()=>f.service.setConversationPinned(chats[0].id,'yes'),/invalid-conversation-pin/);
 await assert.rejects(f.service.searchConversations('different',false,first.nextCursor),/invalid-conversation-cursor/);
 await assert.rejects(f.service.searchConversations('',true,first.nextCursor),/invalid-conversation-cursor/);
 // Old numeric clients retain their chronological contract.
 assert.equal(f.service.inbox.conversations().items[0].id,chats[64].id);
});
test('search finds old user messages and public answers beyond the latest 100, treats wildcard text literally, and opens only the selected conversation',async t=>{
 const f=fixture(t),chat=f.service.createConversation('old'),other=f.service.createConversation('other');
 const old=turn(f.service,chat,'first','一百則以前的要求','唯一回答 needle_100% <img> Ω',2);
 for(let i=0;i<105;i++)turn(f.service,chat,'new-'+i,'new message '+i);
 assert.equal(f.service.inbox.list(chat.workId,100).some(item=>item.id===old.id),false);
 const page=await f.service.searchConversations('NEEDLE_100% 一百則');assert.equal(page.items.length,1);
 assert.equal(page.items[0].match.requestId,old.id);assert.equal(page.items[0].match.revision,2);
 assert.equal((await f.service.conversationInput(chat.id,old.id)).outcome.message,'唯一回答 needle_100% <img> Ω');
 await assert.rejects(f.service.conversationInput(other.id,old.id),/conversation-input-not-found/);
 await assert.rejects(f.service.conversationInput(chat.id,'missing'),/conversation-input-not-found/);
 assert.equal((await f.service.searchConversations("%' OR 1=1 --")).items.length,0);
 await assert.rejects(f.service.searchConversations('x'.repeat(201)),/invalid-conversation-query/);
 assert.equal((await f.service.searchConversations('Ω')).items.length,1);
});
test('source-filtered answers cannot appear in search snippets or single-input views; no model or new request is dispatched',async t=>{
 const f=fixture(t),chat=f.service.createConversation('source');const item=turn(f.service,chat,'one','public question','withdrawn-secret');
 f.service.renameConversation(chat.id,'Neutral',f.service.inbox.conversation(chat.id).title);
 // Exercise the same presentation boundary used by inputs/events with a deterministic source-validity stand-in.
 f.service.options.inputFiles={};f.service.inspect=async(_work,read)=>read({continuationPhase:()=>({revision:1}),filterKnowledgeOutcome:()=>undefined});
 assert.equal((await f.service.searchConversations('withdrawn-secret')).items.length,0);
 const page=await f.service.searchConversations('public');assert.equal(page.items[0].match.kind,'message');
 assert.doesNotMatch(JSON.stringify(await f.service.conversationInput(chat.id,item.id)),/withdrawn-secret/);
 assert.equal(f.service.inbox.list(chat.workId,500).length,1);
});

test('exactly 30 results have no empty next page and mismatched legacy rows are excluded',async t=>{
 const f=fixture(t);const chats=Array.from({length:30},(_,i)=>f.service.createConversation('page-'+i));
 assert.equal((await f.service.searchConversations('')).nextCursor,null);
 const old=turn(f.service,chats[0],'old','legacyneedle');f.service.renameConversation(chats[0].id,'Neutral',f.service.inbox.conversation(chats[0].id).title);
 assert.throws(()=>f.service.inbox.submit({conversationId:chats[0].id,clientRequestId:'bad',binding:{workId:chats[1].workId,revision:1},message:'bad'}),/conversation-binding-conflict/);
 f.service.inbox.db.prepare('UPDATE inbox_requests SET workId=? WHERE id=?').run(chats[1].workId,old.id);
 assert.equal((await f.service.searchConversations('legacyneedle')).items.length,0);
});

test('real inspect failures are isolated, user text avoids opening Main, and scans are bounded with resumable empty pages',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mira-catalog-open-'));let opens=0;
 const service=new MainService({inboxFile:join(dir,'inbox.sqlite'),inputFiles:{directory:dir,policy:{maxBytes:65536,allowedExtensions:['.md']}},
  openWork:async()=>{opens++;throw Error('unavailable-work');}});
 t.after(async()=>{await service.close();rmSync(dir,{recursive:true,force:true});});
 for(let i=0;i<35;i++){const chat=service.createConversation('open-'+i);turn(service,chat,'one','question-userneedle','answer-secret');service.renameConversation(chat.id,'Neutral',service.inbox.conversation(chat.id).title);}
 const users=await service.searchConversations('userneedle');assert.equal(users.items.length,30);assert.equal(opens,0);
 const page=await service.searchConversations('answer-secret');assert.equal(page.items.length,0);assert.equal(page.unavailableConversations,30);assert.ok(page.nextCursor);assert.equal(opens,30);
 const next=await service.searchConversations('answer-secret',false,page.nextCursor);assert.equal(next.items.length,0);assert.equal(next.unavailableConversations,5);assert.equal(next.nextCursor,null);assert.equal(opens,35);
});

test('a withdrawal during an awaited search rejects the stale page instead of labeling it with a new source cursor',async t=>{
 const f=fixture(t),chat=f.service.createConversation('race');turn(f.service,chat,'one','question','race-answer');
 f.service.options.inputFiles={};f.service.inspect=async(_id,read)=>{
  const result=read({continuationPhase:()=>({revision:1}),filterKnowledgeOutcome:value=>value});
  f.service.inbox.db.prepare('INSERT INTO inbox_events(conversationId,requestId,kind,data,at) VALUES (?,?,?,?,?)').run(chat.id,'one','source-invalidated','{}',Date.now());return result;
 };
 await assert.rejects(f.service.searchConversations('race-answer'),/conversation-search-changed/);
});
