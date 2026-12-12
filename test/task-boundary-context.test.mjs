import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {projectTurnBoundaryContext,readArchivedTurn,projectPressureContext,
  resolveContextProjectionPolicy} from '../src/runtime/context/context-projection.ts';
import {localContextBudget} from '../src/runtime/providers/local-context-budget.ts';
import {MainJournal,digest} from '../src/runtime/main/main-journal.ts';

const createTemp=()=>{const directory=mkdtempSync(join(tmpdir(),'mira-task-boundary-'));
  return {path:directory,close(){rmSync(directory,{recursive:true,force:true});}};};
const grant={id:'task-boundary-test',provider:'local-openai',model:'local',expiresAt:Date.now()+3600000,maxCalls:100,window:'utc-day'};
const journalAt=(name)=>{const temp=createTemp();const journal=new MainJournal(join(temp.path,name),grant);
  const close=journal.close.bind(journal);
  return Object.assign(journal,{close(){close();temp.close();}});};

// Tool results and final answers are synthetic here; owner turns are exact strings.
const tool=(text)=>({role:'toolResult',toolName:'read_path',toolCallId:'tool-'+text,
  content:[{type:'text',text}],isError:false});
const answer=(text)=>({role:'assistant',stopReason:'stop',content:[{type:'text',text}],
  api:'openai-completions',provider:'openai',model:'m',usage:{input:100,output:20,cacheRead:0,cacheWrite:0,totalTokens:120},timestamp:0});
const owner=(text)=>({role:'user',content:text,timestamp:0});
const scope='task-boundary-test';
const conversation=()=>[
  owner('first task question'),tool('FIRST OUTPUT '.repeat(500)),answer('First conclusion.'),
  owner('second task question'),tool('SECOND OUTPUT '.repeat(500)),answer('Second conclusion.'),
  owner('third task question'),answer('Third answer in progress.'),
];
const hash=(messages)=>digest(messages);
const hasText=(message,text)=>Array.isArray(message.content)
  ?message.content.some(b=>b.type==='text'&&b.text.includes(text)):message.content===text;

test('task boundary archives only closed tool turns, preserves exact owners and final answers, and is replayable',()=>{
  const messages=conversation();
  const first=projectTurnBoundaryContext(scope,messages);
  assert.equal(JSON.stringify(first.messages),JSON.stringify(projectTurnBoundaryContext(scope,messages).messages));
  assert.equal(first.messages.filter(m=>m.role==='user').length,3);
  assert.equal(first.messages.filter(m=>m.role==='toolResult').length,0);
  assert.equal(first.messages.filter(m=>m.role==='assistant'&&m.stopReason==='stop').length,3);
  for(const text of ['first task question','second task question','third task question'])
    assert.ok(first.messages.some(m=>m.role==='user'&&hasText(m,text)));
  for(const text of ['First conclusion.','Second conclusion.','Third answer in progress.'])
    assert.ok(first.messages.some(m=>m.role==='assistant'&&hasText(m,text)));
  // The newest complete exchange stays verbatim: its conclusion and its tool round.
  assert.ok(first.messages.some(m=>m.role==='assistant'&&hasText(m,'Second conclusion.')));
  assert.ok(first.stats.savedBytes>0);
});

test('within one turn the prefix is byte-for-byte unchanged, so prompt cache survives',()=>{
  const messages=conversation();
  const keptBefore=projectTurnBoundaryContext(scope,messages).messages;
  const extended=[...messages,owner('new task'),answer('new answer.')];
  const keptAfter=projectTurnBoundaryContext(scope,extended).messages;
  for(const text of ['first task question','second task question'])
    assert.ok(keptAfter.some(m=>m.role==='user'&&hasText(m,text)));
  // The archived prefix through the first closed turn is unchanged.
  const firstBoundary=keptBefore.findIndex((m,i)=>i>0&&m.role==='user');
  assert.ok(firstBoundary>0);
  assert.equal(JSON.stringify(keptBefore.slice(0,firstBoundary)),JSON.stringify(keptAfter.slice(0,firstBoundary)));
});

test('archived turn text is readable by reference and contains only the original answer text',()=>{
  const messages=conversation();
  const projected=projectTurnBoundaryContext(scope,messages);
  const notice=projected.messages.find(m=>m.role==='user'&&Array.isArray(m.content)&&
    m.content.some(b=>b.type==='text'&&b.text.includes('mira_memory read')));
  assert.ok(notice);
  const ref=JSON.stringify(notice).match(/m_[a-f0-9]{40}/)[0];
  const read=readArchivedTurn(scope,messages,{ref});
  assert.ok(read);
  assert.ok(JSON.stringify(read).includes('FIRST OUTPUT'));
  // A turn that was never archived has no reference.
  assert.equal(readArchivedTurn(scope,messages,{ref:'m_'+'0'.repeat(40)}),undefined);
});

test('an unfinished or protected exchange is never archived',()=>{
  const messages=[owner('question'),answer('partial.'),owner('next'),answer('done.'),owner('last'),answer('still working.')];
  const projected=projectTurnBoundaryContext(scope,messages);
  assert.equal(projected.messages.filter(m=>m.role==='assistant').length,3);
  assert.ok(!JSON.stringify(projected.messages).includes('mira_memory read'));
});

test('old projection schemas replay unchanged',()=>{
  const journal=journalAt('old.sqlite');
  const budget=localContextBudget(128000,4096,'0'.repeat(64),1024);
  journal.fixed('context-projection:new-conversation',{schema:4,strategy:'cache-stable-high-water-v1',triggerTokens:100,ceilingTokens:200});
  assert.equal(resolveContextProjectionPolicy({journal,key:'context-projection:new-conversation',newConversation:true,
    provider:'local-openai',model:'local'}),3);
  journal.fixed('context-projection:old-2',{schema:2,recentGroups:1,budget});
  assert.equal(resolveContextProjectionPolicy({journal,key:'context-projection:old-2',newConversation:false,
    provider:'local-openai',model:'local'}),1);
  journal.fixed('context-projection:old-3',{schema:3,strategy:'pressure-full-3-1',budget});
  assert.equal(resolveContextProjectionPolicy({journal,key:'context-projection:old-3',newConversation:false,
    provider:'local-openai',model:'local'}),1);
  journal.close();
});

test('a new local conversation gets the schema 5 pressure policy and its budget is validated on replay',()=>{
  const journal=journalAt('new.sqlite');
  const budget=localContextBudget(128000,4096,'0'.repeat(64),1024);
  assert.equal(resolveContextProjectionPolicy({journal,key:'context-projection:new-conversation',newConversation:true,
    provider:'local-openai',model:'local-main',counter:{budget},connectionProfile:budget.connectionProfile}),1);
  assert.deepEqual(journal.get('context-projection:new-conversation'),
    {schema:5,strategy:'turn-boundary-pressure-v1',budget});
  assert.equal(resolveContextProjectionPolicy({journal,key:'context-projection:new-conversation',newConversation:false,
    provider:'local-openai',model:'local-main',counter:{budget},connectionProfile:budget.connectionProfile}),1);
  journal.close();
});

test('a plain long chat is not blocked: old owner turns are indexed out of the request',async()=>{
  const messages=[];
  for(let i=0;i<80;i++)messages.push(owner('task '+i),answer('reply '+i+' '.repeat(200)));
  const budget=localContextBudget(4096,1024,'0'.repeat(64),512);
  let calls=0;
  const counter={budget,async count(packet){calls++;return Math.floor(Buffer.byteLength(JSON.stringify(packet.messages))/3);}};
  const boundary={events:[],taskId:'task-plain',accept:()=>true};
  const selected=await projectPressureContext(scope,messages,counter,[],boundary);
  assert.ok(selected.stats.capacity.state!=='blocked');
  assert.ok(calls>0);
  assert.ok(selected.messages.some(m=>m.role==='user'&&hasText(m,'mira_memory read')));
  assert.ok(hasText(selected.messages.at(-2),'task 79'));
  assert.ok(hasText(selected.messages.at(-1),'reply 79'));
  assert.ok(!selected.messages.some(m=>hasText(m,'task 0')));
});

test('capacity recovery records one immutable handoff and replay reuses it without a new event',()=>{
  const journal=journalAt('handoff.sqlite');
  const messages=conversation();
  const event={schema:1,taskId:'task-a',turn:3,drop:1,messageCount:messages.length,
    transcriptHash:hash(messages)};
  journal.recordAutomaticContextHandoff('scope',event);
  assert.equal(journal.automaticContextHandoffs('scope').length,1);
  // Same-generation retry reuses the committed cut, and later turns continue to reuse it.
  const retry=projectTurnBoundaryContext(scope,messages,journal.automaticContextHandoffs('scope'),'task-a');
  assert.equal(retry.messages.filter(m=>m.role==='toolResult').length,0);
  assert.ok(!retry.messages.some(m=>hasText(m,'first task question')||hasText(m,'First conclusion.')));
  assert.ok(retry.messages.some(m=>hasText(m,'mira_memory read')));
  const nextTurn=[...messages,owner('fourth task'),answer('Fourth.')];
  const grown=projectTurnBoundaryContext(scope,nextTurn,journal.automaticContextHandoffs('scope'),'task-b');
  assert.ok(!grown.messages.some(m=>hasText(m,'first task question')||hasText(m,'First conclusion.')));
  assert.equal(journal.automaticContextHandoffs('scope').length,1);
  // A different transcript at the same position does not reuse the old cut.
  const changed=[...messages.slice(0,5),owner('a different request'),answer('different answer.')];
  const other=projectTurnBoundaryContext(scope,changed,journal.automaticContextHandoffs('scope'),'task-a');
  assert.ok(other.messages.some(m=>hasText(m,'first task question')));
  assert.ok(other.messages.some(m=>hasText(m,'First conclusion.')));
  journal.close();
});

test('a single message over the cap is not handed off to fit itself',()=>{
  const journal=journalAt('single.sqlite');
  const messages=[owner('one enormous request'),answer('one enormous answer')];
  const projected=projectTurnBoundaryContext(scope,messages,[],'task-a');
  assert.equal(projected.messages.length,2);
  assert.equal(projected.stats.savedBytes,0);
  assert.equal(journal.automaticContextHandoffs('scope').length,0);
  journal.close();
});