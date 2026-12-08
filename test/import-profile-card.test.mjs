import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {importCard,cardWrites} from '../scripts/import-profile-card.mjs';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';

const card={entries:[
  {id:'language',kind:'preference',title:'說話用台灣正體中文',statement:'跟我說話用正體中文、台灣用語',topics:['語言']},
  {id:'capstone',kind:'fact',title:'畢業專題是 Mira',statement:'我的畢業專題是 Mira 这个助理',topics:['專題']}]};

test('the card is only shown until --apply, then written once as the owner\'s own words',t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-card-')),file=join(root,'memory.sqlite');t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.deepEqual(importCard(file,card).map(r=>r.action),['would-write','would-write']);
  assert.equal(existsSync(file),false);
  const access={scopes:['user:owner'],dataClasses:['private']};
  let store=new ContextMemory(file);assert.equal(store.brief(access).length,0);store.close();
  assert.deepEqual(importCard(file,card).map(r=>r.action),['would-write','would-write']);
  store=new ContextMemory(file);assert.equal(store.brief(access).length,0);store.close();
  assert.deepEqual(importCard(file,card,{apply:true}).map(r=>r.action),['written','written']);
  assert.deepEqual(importCard(file,card,{apply:true}).map(r=>r.action),['kept','kept']);
  store=new ContextMemory(file);
  try{
    const b=store.brief(access);assert.equal(b.length,2);assert.ok(b.every(x=>x.by==='你說的'));
    // Written through the same Taiwan Traditional repair as conversation memory.
    assert.match(store.get('profile-capstone',access).statement,/這個助理/);
    // The owner deletes one on the memory page: a later run says so and leaves it deleted (final review 2026-11-29).
    store.ownerEdit('page-del','profile-language',{remove:true},access,1);
  }finally{store.close();}
  assert.deepEqual(importCard(file,card,{apply:true}).map(r=>r.action),['kept-deleted','kept']);
  store=new ContextMemory(file);
  try{assert.equal(store.get('profile-language',access,true).status,'retracted');}finally{store.close();}
  // A title too long in bytes stops the import before any write.
  assert.throws(()=>cardWrites({entries:[{id:'long',kind:'fact',title:'長'.repeat(100),statement:'x'}]}),/bad-text/);
});

test('a card never stores a password, and bad ids or kinds are refused',()=>{
  assert.throws(()=>cardWrites({entries:[{id:'wifi',kind:'fact',title:'Wi-Fi',statement:'家裡 Wi-Fi 密碼是 abc12345'}]}),/memory-sensitive-data/);
  assert.throws(()=>cardWrites({entries:[{id:'Bad Id',kind:'fact',title:'x',statement:'y'}]}),/bad-id/);
  assert.throws(()=>cardWrites({entries:[{id:'x',kind:'policy',title:'x',statement:'y'}]}),/bad-kind/);
  assert.throws(()=>cardWrites({entries:[]}),/empty/);
});
