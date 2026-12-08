// Put the owner's approved 「關於你」 card into the personal memory book (owner 2026-11-28: a short card about the owner,
// drafted for the owner to review first; nothing is imported before that).
//
//   node --experimental-strip-types scripts/import-profile-card.mjs --memory <memory.sqlite> --card <card.json> [--apply]
//
// Without --apply it only prints what it would write. Each entry is the owner's own words (你說的) entered outside a
// conversation, recorded like an edit on the memory page, so later corrections never need a conversation to resolve
// it. An entry whose id already exists is left as it is; run it again and nothing changes.
import {existsSync,readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ContextMemory} from '../src/runtime/context/context-memory.ts';
import {personalText,USER_STATEMENT_CONDITIONS} from '../src/runtime/context/memory-tools.ts';
import {toTaiwanTraditional} from '../src/runtime/main/zh-tw.ts';
import {digest} from '../src/runtime/main/main-journal.ts';

const KINDS=['preference','fact','decision'];
/** The card's entries as memory writes; throws on anything a card must not hold (credentials, unknown kinds). */
export function cardWrites(card,{scope='user:owner'}={}){
  if(!card||!Array.isArray(card.entries)||!card.entries.length)throw Error('profile-card-empty');
  const ids=new Set();
  return card.entries.map((entry,i)=>{
    const id='profile-'+String(entry?.id??'');
    if(!/^profile-[a-z0-9-]{1,40}$/.test(id)||ids.has(id))throw Error('profile-card-bad-id: entry '+(i+1));
    ids.add(id);
    if(!KINDS.includes(entry.kind))throw Error('profile-card-bad-kind: '+id);
    const statement=personalText(toTaiwanTraditional(String(entry.statement??'').trim()));
    const title=personalText(toTaiwanTraditional(String(entry.title??'').trim()));
    // The store counts bytes (title 240, statement 8192); checked here so a bad entry stops the import before any write.
    if(!statement||!title||Buffer.byteLength(title)>240||Buffer.byteLength(statement)>8192)throw Error('profile-card-bad-text: '+id);
    const topics=Array.isArray(entry.topics)?entry.topics.map(String).slice(0,8):[];
    return {id,expectedVersion:0,scope,kind:entry.kind,title,statement,conditions:USER_STATEMENT_CONDITIONS,topics,
      origin:'user-statement',status:'active',dataClass:'private',
      source:{kind:'user-message',ref:'owner-memory-page',hash:digest(statement),quote:statement},
      reason:'owner approved the 關於你 card'};
  });
}
export function importCard(memoryFile,card,{apply=false,scope='user:owner'}={}){
  const writes=cardWrites(card,{scope}),access={scopes:[scope],dataClasses:['private']};
  // A dry run never creates the memory file.
  if(!apply&&!existsSync(memoryFile))return writes.map(w=>({id:w.id,action:'would-write',title:w.title}));
  const store=new ContextMemory(memoryFile),out=[];
  try{
    for(const w of writes){
      // Deleted entries count too: an entry the owner removed on the memory page stays removed (final review 2026-11-29).
      let existing;try{existing=store.get(w.id,access,true);}catch{/* new entry */}
      if(existing){out.push({id:w.id,action:existing.status==='retracted'?'kept-deleted':'kept',title:existing.title});continue;}
      if(apply){const receipt=store.write('profile-card:'+w.id,w,access);if(receipt?.version!==1)throw Error('profile-card-write-unexpected: '+w.id);}
      out.push({id:w.id,action:apply?'written':'would-write',title:w.title});
    }
  }finally{store.close();}
  return out;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const arg=name=>{const i=process.argv.indexOf(name);return i>0?process.argv[i+1]:undefined;};
  const memory=arg('--memory'),cardPath=arg('--card');
  if(!memory||!cardPath){console.error('usage: --memory <memory.sqlite> --card <card.json> [--apply]');process.exit(2);}
  const result=importCard(memory,JSON.parse(readFileSync(cardPath,'utf8')),{apply:process.argv.includes('--apply')});
  for(const r of result)console.log(r.action.padEnd(12),r.id,r.title??'');
}
