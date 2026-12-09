import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {ContextMemory,recallTerms} from '../src/runtime/context/context-memory.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
import {personaText} from '../src/runtime/main/persona.ts';
import {personalText,quoteMatchesStatement,retractionQuote} from '../src/runtime/context/memory-tools.ts';

const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const say=text=>fauxAssistantMessage(text,{stopReason:'stop'});
// Main's turn ends with a plain reply (no finish_turn since 2026-11-29); the name is kept for the cases below.
const finish=message=>say(message);
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const before=c=>JSON.stringify(c.messages.slice(0,c.messages.findLastIndex(m=>m.role==='user')));
const userText=c=>{const m=c.messages.findLast(m=>m.role==='user');return typeof m.content==='string'?m.content:m.content.map(b=>b.text??'').join('');};

function setup(t,{personal=true,provider='faux'}={}){
  const root=mkdtempSync(join(tmpdir(),'mira-personal-')),memory={file:join(root,'memory.sqlite'),scopes:['user:owner'],dataClasses:['private'],personal};
  const store=new ContextMemory(memory.file),opened=[];
  t.after(async()=>{for(const main of opened)await main.close();store.close();assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-personal-'));rmSync(root,{recursive:true,force:true});});
  return {root,memory,store,async open(responses,id='work',extra={}){
    const faux=fauxProvider({api:'personal-'+id,tokensPerSecond:0,...(extra.grant&&extra.grant.provider!=='faux'?{provider:extra.grant.provider}:{})});faux.setResponses(responses);const models=createModels();models.setProvider(faux.provider);
    const options={directory:join(root,id),workId:id,models,authorize:async()=>({apiKey:'test'}),sources:[],memory,
      grant:{id:'grant-'+id,provider,model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15},...extra};
    const main=await openMain(options);opened.push(main);return {main,faux};
  }};
}
test('personal mode: a new revision still carries Mira\'s newest reply text; ordinary mode keeps it archived',async t=>{
  for(const personal of [true,false]){
    const id='w-'+personal,grant={id:'grant-'+id,provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
    const f=setup(t,{personal}),r=await f.open([say('紅茶比較好，因為你說過怕苦。')],id,{grant});
    // A new revision of the same work: the first turn is now history, not live messages.
    await r.main.run('one','紅茶還是綠茶？');await r.main.amend();await r.main.close();
    let seen;const again=await f.open([c=>{seen=JSON.stringify(c.messages[0]?.sections?.work_history??'');return say('好');}],id,{grant});
    await again.main.run('two','為什麼？');assert.equal(again.main.binding.revision,2);assert.match(seen,/紅茶還是綠茶/);
    if(personal)assert.match(seen,/紅茶比較好，因為你說過怕苦/);else assert.doesNotMatch(seen,/紅茶比較好，因為你說過怕苦/);
  }
});

const seed=(f,id,title,statement,capturedAt)=>{
  f.store.write('seed-'+id,{id,expectedVersion:0,scope:'user:owner',kind:'fact',title,statement,conditions:'一般對話',topics:[],
    origin:'user-statement',status:'active',dataClass:'private',source:{kind:'user-message',ref:'input:seed',hash:digest(statement),quote:statement},reason:'seed'},f.memory);
};

test('personal brief keeps standing preferences and policies ahead of newer records within its UTF-8 budget',t=>{
  const {memory,store}=setup(t),realNow=Date.now;
  let capturedAt=Date.UTC(2026,10,1);
  const write=(id,kind,statement)=>store.write('seed-'+id,{id,expectedVersion:0,scope:'user:owner',kind,title:'測試',statement,
    conditions:'一般對話',topics:[],origin:'user-statement',status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:seed',hash:digest(statement),quote:statement},reason:'seed'},memory);
  const bytes=items=>Buffer.byteLength(JSON.stringify(items));
  try{
    Date.now=()=>capturedAt++;
    write('preference','preference','使用臺灣繁體中文'.repeat(6));
    write('policy','policy','保留原始資料來源'.repeat(6));
    write('first-fact','fact','專題會議在週三');
    const spareBudget=640,brief=store.brief(memory,spareBudget);
    assert.deepEqual(brief.map(({id,layer})=>[id,layer]),[['policy','core'],['preference','core'],['first-fact','recent']]);
    assert.ok(bytes(brief.slice(0,2))>Math.floor(spareBudget*0.6));
    assert.ok(bytes(brief)<=spareBudget);

    for(let i=0;i<24;i++)write('new-fact-'+i,'fact','今天更新專題進度');
    const busyBudget=900,busy=store.brief(memory,busyBudget);
    assert.deepEqual(busy.slice(0,2).map(({id,layer})=>[id,layer]),[['policy','core'],['preference','core']]);
    assert.equal(busy[2].id,'new-fact-23');
    assert.ok(busy.slice(2).every(({layer})=>layer==='recent'));
    assert.ok(!busy.some(({id})=>id==='first-fact'));
    assert.ok(bytes(busy)<=busyBudget);
  }finally{Date.now=realNow;}
});

test('personal remember rejects a meta-quote as owner words and saves the inferred summary under Mira',async t=>{
  const f=setup(t),quote='????航閬釣???嗥?閮剖?鈭?',statement='?思??之??銝?亙?典???';
  const note={id:'summary',expectedVersion:0,scope:'user:owner',kind:'decision',title:'工作摘要',statement,
    conditions:'後續專題',topics:[],origin:'user-statement',evidence:'current-request',quote,reason:'保留先前的決定'};
  const translation={...note,id:'language',kind:'preference',title:'回覆語言',quote:'Use Traditional Chinese',statement:'雿輻蝜?銝剜?'};
  assert.equal(quoteMatchesStatement(quote,statement),false);
  assert.equal(quoteMatchesStatement('把剛剛討論的內容記一下','專題使用三組實驗'),false);
  assert.equal(quoteMatchesStatement(translation.quote,'使用繁體中文'),true);
  const r=await f.open([call('remember',note),c=>{
    assert.match(JSON.stringify(c.messages.at(-1)),/memory-user-statement-quote-mismatch/);
    assert.deepEqual(f.store.snapshot(f.memory).entries,[]);
    return call('remember',{...note,origin:'assistant-inference'});
  },c=>{assert.equal(last(c).status,'active');return say('好。');},
  call('remember',translation),c=>{assert.equal(last(c).status,'active');return say('好。');}]);
  assert.equal((await r.main.run('summary',quote)).state,'answered');
  const summary=f.store.get('summary',f.memory);
  assert.equal(summary.statement,statement);
  assert.equal(summary.status,'active');
  assert.equal(f.store.brief(f.memory)[0].by,'Mira 記的');
  assert.equal((await r.main.run('language',translation.quote)).state,'answered');
  assert.equal(f.store.get('language',f.memory).statement,translation.quote);
});

test('a plain final reply with no tool call is delivered as the answer itself',async t=>{
  const f=setup(t),r=await f.open([say('\n\n嗨，我是 Mira。要聊聊，還是有事要一起弄？')]);
  const out=await r.main.run('one','你好啊');
  assert.equal(out.state,'answered');assert.equal(out.message,'嗨，我是 Mira。要聊聊，還是有事要一起弄？');
  // Replay returns the saved outcome without another model call.
  const count=r.faux.state.callCount;assert.deepEqual(await r.main.run('one','你好啊'),out);assert.equal(r.faux.state.callCount,count);
  // The next turn in the same conversation is not refused.
  r.faux.setResponses([say('好的。')]);assert.equal((await r.main.run('two','謝謝')).state,'answered');
});

test('an empty plain reply still ends as not delivered',async t=>{
  const f=setup(t,{personal:false}),r=await f.open([say('   ')]);
  const out=await r.main.run('one','你好啊');
  assert.equal(out.state,'blocked');assert.equal(out.recovery.reason,'not-delivered');
});

test('the persona and the local time reach the model; the journal keeps the raw user words',async t=>{
  const persona=personaText();
  for(const part of ['【個性】','【說話】','【為你著想的做法】','【不同情況】','【示範】','手帳今天才剛翻開第一頁'])assert.ok(persona.includes(part),part);
  const f=setup(t,{personal:false}),r=await f.open([c=>{const text=JSON.stringify(c.systemPrompt??c);
    assert.match(text,/你是 Mira/);assert.match(text,/台灣慣用的繁體中文/);assert.match(text,/先給答案本身/);
    assert.match(userText(c),/^你好啊\n\n（現在時間：\d{4}-\d\d-\d\d \d\d:\d\d，週.）$/);return finish('嗨');}]);
  assert.equal((await r.main.run('one','你好啊')).state,'answered');
  assert.equal(r.main.receipt('one',1).input.message,'你好啊');
});

test('personal memory: Mira notes the user\'s words directly, and a later conversation sees them in its brief',async t=>{
  const f=setup(t);
  const note={id:'wed-meeting',expectedVersion:0,scope:'user:owner',kind:'fact',title:'週三專題會議',statement:'使用者每週三下午有專題會議',
    conditions:'安排時間時',topics:['行程'],origin:'assistant-inference',evidence:'current-request',quote:'我週三下午有專題會議',reason:'以後安排時間用得到'};
  const r=await f.open([c=>{assert.match(JSON.stringify(c.systemPrompt??c),/記下了/);
    const {evidence,quote}=getCurrentTools(c.messages).find(tool=>tool.name==='remember').parameters.properties;
    assert.match(evidence.description,/'current-request'.*current message.*'source-\.\.\.'.*read_context/);
    assert.match(quote.description,/exact verbatim substring/);
    return call('remember',note);},
    c=>{assert.equal(last(c).status,'active');return finish('好，記下了。\n（記下了：週三下午專題會議）');}]);
  assert.equal((await r.main.run('one','對了，我週三下午有專題會議')).state,'answered');
  assert.equal(f.store.get('wed-meeting',f.memory).status,'active');
  const next=await f.open([c=>{assert.match(before(c),/使用者每週三下午有專題會議/);return say('週三下午有專題會議。');}],'next');
  assert.equal((await next.main.run('q','我週三有什麼事？')).message,'週三下午有專題會議。');
});

test('personal memory: the host fills the scope and writes the 記下了 line from the real write; a model-written one is dropped',async t=>{
  const f=setup(t);
  // Run-02 (2026-11-29): Qwen guessed scope names and every write failed, then said it had saved anyway.
  const note={id:'tea',expectedVersion:0,scope:'user',kind:'preference',title:'喜歡紅茶',statement:'使用者喜歡紅茶',
    conditions:'飲料',topics:[],origin:'user-statement',evidence:'current-request',quote:'我喜歡紅茶',reason:'偏好'};
  const r=await f.open([call('remember',note),finish('好喔。\n（記下了：喜歡紅茶）'),say('那就喝紅茶。\n\n（記下了：假的東西）')]);
  const first=await r.main.run('one','我喜歡紅茶');
  const saved=f.store.get('tea',f.memory);
  assert.equal(saved.status,'active');
  // A 你說的 entry keeps only the owner's words: the model's own conditions are not stored as theirs (run-03).
  assert.equal(saved.conditions,'依你說的原話');
  assert.equal(first.message,'好喔。\n\n（記下了：喜歡紅茶）');
  // Nothing was written in this turn, so the model's own line goes and no host line is added.
  assert.equal((await r.main.run('two','今天喝什麼')).message,'那就喝紅茶。');
});

test('personal memory: a reply that opens with its own 記下了 sentence keeps only the host line; Mira\'s inference stays hers',async t=>{
  const f=setup(t);
  // Run-03 a6: 「記下了：週三下午的專題會議（最近一次是 12 月 2 日）。」 plus the host line said it twice.
  // Run-03 also had Qwen write its own computed dates into the statement of a 你說的 entry.
  const said={id:'meeting',expectedVersion:0,scope:'user',kind:'fact',title:'週三下午专题会议',statement:'週三下午有专题会议。首次記錄於 2026-11-29，對應的會議日為 2026-12-02',
    conditions:'固定每週',topics:[],origin:'user-statement',evidence:'current-request',quote:'幫我記住：我週三下午有專題會議',reason:'日程'};
  const guess={...said,id:'meeting-weekly',title:'可能每週固定',statement:'專題會議可能每週三固定舉行',origin:'assistant-inference',conditions:'未確認'};
  const r=await f.open([call('remember',said),call('remember',guess),
    finish('記下了：週三下午的專題會議（最近一次是 12 月 2 日）。\n\n到那天提前跟我說，我幫你排。')]);
  const reply=await r.main.run('one','幫我記住：我週三下午有專題會議');
  assert.equal(reply.message,'到那天提前跟我說，我幫你排。\n\n（記下了：週三下午專題會議、可能每週固定）');
  const mine=f.store.get('meeting',f.memory),hers=f.store.get('meeting-weekly',f.memory);
  assert.equal(mine.title,'週三下午專題會議');assert.equal(mine.statement,'我週三下午有專題會議');assert.equal(mine.conditions,'依你說的原話');
  assert.equal(hers.origin,'assistant-inference');assert.equal(hers.conditions,'未確認');
});

test('personal memory: a reply that is only its own note line becomes the host line, or an honest no-save',async t=>{
  const f=setup(t);
  const note={id:'tea',expectedVersion:0,scope:'user',kind:'preference',title:'喜歡紅茶',statement:'喜歡紅茶',
    conditions:'飲料',topics:[],origin:'user-statement',evidence:'current-request',quote:'我喜歡紅茶',reason:'偏好'};
  const r=await f.open([call('remember',note),finish('記下了：喜歡紅茶。'),say('記下了：你喜歡綠茶。')]);
  assert.equal((await r.main.run('one','我喜歡紅茶')).message,'（記下了：喜歡紅茶）');
  assert.equal((await r.main.run('two','還有綠茶')).message,'剛才其實沒有改到記憶，要我再試一次嗎？');
});

test('personal memory keeps no secrets, card or ID numbers, and masks phone numbers and email addresses',async t=>{
  const f=setup(t);
  const base={expectedVersion:0,scope:'user',kind:'fact',topics:[],origin:'user-statement',evidence:'current-request',reason:'聯絡'};
  const phone={...base,id:'mom',title:'媽媽的電話',statement:'媽媽的電話 0912-345-678',conditions:'聯絡',quote:'我媽電話 0912-345-678'};
  const card={...base,id:'card',title:'信用卡',statement:'卡號 4111 1111 1111 1111',conditions:'付款',quote:'卡號 4111 1111 1111 1111'};
  const r=await f.open([call('remember',phone),c=>{assert.equal(last(c).status,'active');assert.deepEqual(last(c).notStored,['phone']);return call('remember',card);},
    c=>{assert.match(JSON.stringify(c.messages.at(-1)),/memory-sensitive-data/);return finish('號碼這類我不記，只記下有這件事。');}]);
  const reply=await r.main.run('one','記住：我媽電話 0912-345-678，卡號 4111 1111 1111 1111');
  // The note must not read as if the number itself was saved.
  assert.equal(reply.message,'號碼這類我不記，只記下有這件事。\n\n（記下了：媽媽的電話；電話號碼沒有存下來）');
  const saved=f.store.get('mom',f.memory);
  assert.equal(saved.statement,'我媽電話 〔電話〕');assert.equal(saved.source.quote,'我媽電話 〔電話〕');
  assert.throws(()=>f.store.get('card',f.memory));
});

test('personal memory: after the owner edits an entry on the page, the conversation it came from still answers',async t=>{
  const f=setup(t);
  const note={id:'wed',expectedVersion:0,scope:'user:owner',kind:'fact',title:'週三會議',statement:'使用者週三下午有專題會議',
    conditions:'行程',topics:[],origin:'user-statement',evidence:'current-request',quote:'我週三下午有專題會議',reason:'行程'};
  const grant={id:'grant-edit',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const r=await f.open([call('remember',note),finish('好')],'edit',{grant});
  await r.main.run('one','我週三下午有專題會議');
  // A page edit is filtered like Mira's own writes (final review 2026-11-29).
  assert.throws(()=>r.main.memoryOwnerEdit('wed',1,{statement:'家裡 Wi-Fi 密碼是 abc12345'}),/memory-edit-sensitive/);
  assert.throws(()=>r.main.memoryOwnerEdit('wed',1,{title:'很長'.repeat(50)}),/invalid-memory-edit/);
  const edited=r.main.memoryOwnerEdit('wed',1,{statement:'使用者週三下午三点有專題會議，電話 0912-345-678'});
  assert.equal(edited.version,2);
  const access={scopes:['user:owner'],dataClasses:['private']};
  assert.equal(f.store.get('wed',access).statement,'使用者週三下午三點有專題會議，電話 〔電話〕');
  assert.throws(()=>r.main.memoryOwnerEdit('wed',1,{statement:'舊版本上的修改'}),/memory-edit-stale/);
  // The service sees the changed view in planInputRefresh and moves the work to a new revision; same steps here.
  assert.ok(r.main.planInputRefresh({requestId:'two',revision:1,message:'週三幾點？'}));
  await r.main.amend();await r.main.close();
  // The new revision renders a fresh brief, so the owner's edit is in it (positive control for the delete test below).
  const again=await f.open([c=>{assert.match(c.messages.find(m=>m.role==='system').sections.user_memory,/週三下午三點/);return say('三點，記得帶筆電。');}],'edit',{grant});
  const out=await again.main.run('two','週三幾點？');
  assert.equal(out.state,'answered');assert.equal(out.message,'三點，記得帶筆電。');
});

test('the script repair is skipped when the user writes in Simplified',async t=>{
  const f=setup(t),r=await f.open([say('这个没问题'),say('这个没问题')]);
  assert.equal((await r.main.run('one','这个可以吗？请用简体回答')).message,'这个没问题');
  assert.equal((await r.main.run('two','這樣可以嗎？')).message,'這個沒問題');
});

test('personal memory: an older entry outside the brief is recalled on the user turn by keywords',async t=>{
  const f=setup(t),now=Date.now();
  seed(f,'old-plant','陽台的薄荷','使用者陽台種了一盆薄荷，夏天要每天澆水',now-90*86400000);
  for(let i=0;i<40;i++)seed(f,'filler-'+i,'雜記 '+i,'與主題無關的長段落。'.repeat(20),now-i*1000);
  const r=await f.open([c=>{assert.doesNotMatch(before(c),/薄荷/);
    assert.match(userText(c),/記憶本裡可能相關的舊紀錄[\s\S]*薄荷/);return say('記得要澆水。');}]);
  assert.equal((await r.main.run('one','我的薄荷要怎麼照顧？')).state,'answered');
});

test('one conversation switched local → cloud → local: every Main the owner selects gets the memory (owner 2026-12-02)',async t=>{
  const f=setup(t);seed(f,'plant','陽台的薄荷','使用者陽台種了一盆薄荷，每週二澆水',Date.now());
  const until=Date.now()+60000,grant=provider=>({grant:{id:'grant-'+provider,provider,model:'faux-1',expiresAt:until,maxCalls:15}});
  const all=c=>JSON.stringify(c);let localSeen,cloudSeen,againSeen;
  const a=await f.open([c=>{localSeen=all(c);return say('記得澆水。');}],'same',grant('faux'));
  assert.equal((await a.main.run('one','我的薄荷要怎麼照顧？')).state,'answered');await a.main.close();
  const b=await f.open([c=>{cloudSeen=all(c);return say('每週二。');}],'same',grant('anthropic'));
  const cloudOut=await b.main.run('two','我多久澆一次？');assert.equal(cloudOut.state,'answered',JSON.stringify(cloudOut));
  assert.equal(b.main.memoryBrowse().total,1,'the memory page works under a cloud Main');await b.main.close();
  const c=await f.open([c=>{againSeen=all(c);return say('好。');}],'same',grant('faux'));
  assert.equal((await c.main.run('three','謝謝')).state,'answered');
  for(const seen of [localSeen,cloudSeen,againSeen])assert.match(seen,/每週二澆水/);
  assert.match(againSeen,/我多久澆一次/,'the cloud turn stays in the conversation history');
});

test('a conversation continued without personal memory drops the brief stored by an earlier personal turn',async t=>{
  const f=setup(t);seed(f,'plant','陽台的薄荷','使用者陽台種了一盆薄荷，每週二澆水',Date.now());
  const until=Date.now()+60000,grant={grant:{id:'grant-x',provider:'faux',model:'faux-1',expiresAt:until,maxCalls:15}};
  let first,later;
  const a=await f.open([c=>{first=JSON.stringify(c);return say('記得澆水。');}],'same',grant);
  assert.equal((await a.main.run('one','我的薄荷要怎麼照顧？')).state,'answered');await a.main.close();
  const b=await f.open([c=>{later=JSON.stringify(c);return say('好。');}],'same',{...grant,memory:undefined});
  assert.equal((await b.main.run('two','謝謝')).state,'answered');
  assert.match(first,/每週二澆水/);assert.doesNotMatch(later,/每週二澆水/);assert.match(later,/我的薄荷要怎麼照顧/);
});

test('recall terms and ranking: Chinese bigrams match, stop words do not',()=>{
  assert.ok(recallTerms('我週三有什麼事？').includes('週三'));
  assert.ok(!recallTerms('我週三有什麼事？').includes('什麼'));
  const root=mkdtempSync(join(tmpdir(),'mira-personal-')),store=new ContextMemory(join(root,'m.sqlite')),access={scopes:['user:owner'],dataClasses:['private']};
  try{
    const f={store,memory:access};
    seed(f,'a','週三專題會議','使用者每週三下午有專題會議',1);seed(f,'b','喜歡的顏色','使用者喜歡綠色',2);
    assert.deepEqual(store.recall(access,'我週三有什麼事？').map(r=>r.id),['a']);
    assert.deepEqual(store.recall(access,'今天天氣如何').map(r=>r.id),[]);
    assert.deepEqual(store.brief(access).map(r=>r.id).sort(),['a','b']);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('owner edit and delete from the memory page',()=>{
  const root=mkdtempSync(join(tmpdir(),'mira-personal-')),store=new ContextMemory(join(root,'m.sqlite')),access={scopes:['user:owner'],dataClasses:['private']};
  try{
    const f={store,memory:access};seed(f,'a','週三專題會議','使用者每週三下午有專題會議',1);
    store.ownerEdit('op-1','a',{statement:'使用者每週四下午有專題會議'},access);
    assert.equal(store.get('a',access).statement,'使用者每週四下午有專題會議');assert.equal(store.get('a',access).version,2);
    store.ownerEdit('op-2','a',{remove:true},access);
    assert.throws(()=>store.get('a',access),/memory-not-in-scope/);
    assert.equal(store.search(access,'').total,0);
  }finally{store.close();rmSync(root,{recursive:true,force:true});}
});

test('personal mode: Mira writes her diary and adjusts her style; the diary never reaches a prompt and the style shows from the next conversation',async t=>{
  const f=setup(t);
  const {MiraDiary,diaryFile}=await import('../src/runtime/main/mira-diary.ts');
  const prompts=[];const seen=c=>{prompts.push({system:JSON.stringify(c.messages.find(m=>m.role==='system')),all:JSON.stringify(c)});};
  const r=await f.open([
    c=>{seen(c);assert.match(JSON.stringify(c),/write_diary/);assert.match(JSON.stringify(c),/adjust_style/);
      return call('write_diary',{text:'今天他說晚安前還在改海報，好認真。'});},
    c=>{assert.equal(last(c).written,true);return call('adjust_style',{note:'回覆開頭偶爾說「嗯嗯」',reason:'他自己常這樣說'});},
    c=>{assert.equal(last(c).changed,true);return finish('晚安，早點休息。');},
    c=>{seen(c);return say('好喔。');}]);
  const one=await r.main.run('one','晚安，我先去睡了');
  // Neither tool adds a 記下了 line.
  assert.equal(one.message,'晚安，早點休息。');
  await r.main.run('two','嗯嗯');
  // The style change does not touch the conversation in progress.
  const s0=JSON.parse(prompts[0].system).sections,s1=JSON.parse(prompts[1].system).sections;
  // Only the per-request budget line may change between turns (as before); Mira's style block does not.
  assert.deepEqual(Object.keys(s1).filter(k=>s1[k]!==s0[k]),['main_request_budget']);
  assert.doesNotMatch(prompts[1].system,/嗯嗯」/);
  const next=await f.open([c=>{seen(c);return say('嗯嗯，早安。');}],'next');
  await next.main.run('q','早安');
  const later=prompts[2];
  assert.match(later.system,/最近的小習慣/);assert.match(later.system,/回覆開頭偶爾說「嗯嗯」/);
  // Her own tool call stays in that conversation's history; no other conversation sees the diary.
  assert.doesNotMatch(later.all,/好認真/);
  const diary=new MiraDiary(diaryFile(f.memory.file));
  try{assert.deepEqual(diary.entries().map(e=>e.text),['今天他說晚安前還在改海報，好認真。']);}finally{diary.close();}
  // The welcome page shows the newest line for a week, then nothing.
  assert.equal(next.main.latestDiary().text,'今天他說晚安前還在改海報，好認真。');
  assert.equal(next.main.latestDiary(Date.now()+8*86_400_000),null);
});

test('ordinary mode offers no diary tools',async t=>{
  const f=setup(t,{personal:false});
  const r=await f.open([c=>{assert.doesNotMatch(JSON.stringify(c),/write_diary|adjust_style|mira_style/);return say('嗨');}]);
  await r.main.run('one','你好');
  assert.equal(r.main.latestDiary(),null);
});

test('personal memory: an entry the owner deletes is gone from the next revision\'s brief',async t=>{
  const f=setup(t);
  const note={id:'wed',expectedVersion:0,scope:'user:owner',kind:'fact',title:'週三會議',statement:'使用者週三下午有專題會議',
    conditions:'行程',topics:[],origin:'user-statement',evidence:'current-request',quote:'我週三下午有專題會議',reason:'行程'};
  const grant={id:'grant-del',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const memorySection=c=>c.messages.find(m=>m.role==='system').sections.user_memory;
  const r=await f.open([call('remember',note),finish('好')],'del',{grant});
  await r.main.run('one','我週三下午有專題會議');
  r.main.memoryOwnerEdit('wed',1,{remove:true});
  assert.ok(r.main.planInputRefresh({requestId:'three',revision:1,message:'週三有事嗎？'}));
  await r.main.amend();await r.main.close();
  const again=await f.open([c=>{assert.doesNotMatch(memorySection(c),/專題會議/);return say('沒有記下週三的事。');}],'del',{grant});
  assert.equal((await again.main.run('three','週三有事嗎？')).state,'answered');
});

test('without personal memory Main still gets the persona, without the memory voice or finish_turn',async t=>{
  const f=setup(t,{personal:false});
  const r=await f.open([c=>{const s=c.messages.find(m=>m.role==='system').sections.persona;
    assert.match(s,/你是 Mira/);assert.match(s,/The user sees only your final reply/);
    assert.doesNotMatch(s,/finish_turn|【記憶與日記】/);return say('嗨');}]);
  assert.equal((await r.main.run('one','你好')).state,'answered');
});

test('personal memory: correcting a 你說的 entry keeps only the owner\'s words, newest after the earlier ones',async t=>{
  const f=setup(t);
  const note={id:'wed',expectedVersion:0,scope:'user:owner',kind:'fact',title:'週三專題會議',statement:'使用者週三下午有專題會議',
    conditions:'行程',topics:[],origin:'user-statement',evidence:'current-request',quote:'我週三下午有專題會議',reason:'行程'};
  const fix={...note,expectedVersion:1,statement:'使用者每週三下午三點固定開專題會議',quote:'其實是三點',reason:'時間更正'};
  const r=await f.open([call('remember',note),finish('好'),call('remember',fix),finish('好，改成三點')]);
  await r.main.run('one','我週三下午有專題會議');
  await r.main.run('two','其實是三點');
  const saved=f.store.get('wed',f.memory);
  assert.equal(saved.version,2);
  assert.equal(saved.statement,'我週三下午有專題會議；其實是三點');
  assert.equal(saved.conditions,'依你說的原話');
});

test('personal memory: a stopped turn\'s 記下了 note never labels the next reply',async t=>{
  const f=setup(t);
  const note={id:'tea',expectedVersion:0,scope:'user:owner',kind:'preference',title:'喜歡紅茶',statement:'喜歡紅茶',
    conditions:'飲料',topics:[],origin:'user-statement',evidence:'current-request',quote:'我喜歡紅茶',reason:'偏好'};
  const grant={id:'grant-stop',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const r=await f.open([call('remember',note),say('   ')],'stop',{grant});
  const first=await r.main.run('one','我喜歡紅茶');
  assert.equal(first.state,'blocked');
  assert.equal(f.store.get('tea',f.memory).status,'active');
  // The next message rotates the stopped turn into a new revision, as the service does.
  assert.ok(r.main.planInputRefresh({requestId:'two',revision:1,message:'今天天氣如何'}));
  await r.main.amend();await r.main.close();
  const again=await f.open([say('今天天氣不錯。')],'stop',{grant});
  assert.equal((await again.main.run('two','今天天氣如何')).message,'今天天氣不錯。');
});

test('personal memory: many active preferences do not stop conversations (the 16 KB obligation budget is for ordinary mode)',async t=>{
  const f=setup(t),access={scopes:['user:owner'],dataClasses:['private']};
  for(let i=0;i<70;i++)f.store.write('pref-'+i,{id:'pref-'+i,expectedVersion:0,scope:'user:owner',kind:'preference',title:'偏好 '+i,
    statement:'他喜歡第 '+i+' 種說法，回覆時盡量照這樣寫，這一句故意寫長一點，讓紀錄接近真實的大小。',conditions:'聊天時',topics:['偏好'],
    origin:'assistant-inference',status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:synthetic-'+i,hash:digest('q'+i),quote:'我喜歡第 '+i+' 種'},reason:'他自己說的偏好'},access);
  assert.throws(()=>f.store.obligations(access),/exceed-context-budget/);
  const r=await f.open([say('嗨')]);
  assert.equal((await r.main.run('one','你好')).state,'answered');
});

test('personal memory: two edits on the memory page keep the earlier conversation and raise no pending requirement',async t=>{
  const f=setup(t);
  const note={id:'tea',expectedVersion:0,scope:'user:owner',kind:'preference',title:'喜歡紅茶',statement:'我喜歡紅茶',
    conditions:'飲料',topics:[],origin:'user-statement',evidence:'current-request',quote:'我喜歡紅茶',reason:'偏好'};
  const grant={id:'grant-page',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const r=await f.open([call('remember',note),finish('好')],'page',{grant});
  await r.main.run('one','我喜歡紅茶。我在寫畢業專題。');
  r.main.memoryOwnerEdit('tea',1,{statement:'我喜歡烏龍'});
  r.main.memoryOwnerEdit('tea',2,{statement:'我喜歡烏龍和紅茶'});
  assert.ok(r.main.planInputRefresh({requestId:'two',revision:1,message:'我在寫什麼？'}));
  await r.main.amend();await r.main.close();
  let seen='';const again=await f.open([c=>{seen=JSON.stringify(c);return say('你在寫畢業專題。');}],'page',{grant});
  const out=await again.main.run('two','我在寫什麼？');
  assert.match(seen,/畢業專題/);
  assert.equal(out.state,'answered');assert.doesNotMatch(out.message,/待確認/);
});

test('personal memory: correcting an entry whose quote had a phone number keeps the conversation history',async t=>{
  const f=setup(t);
  const note={id:'mom',expectedVersion:0,scope:'user:owner',kind:'fact',title:'媽媽的電話',statement:'媽媽電話 0912-345-678',
    conditions:'聯絡',topics:[],origin:'user-statement',evidence:'current-request',quote:'媽媽電話 0912-345-678',reason:'聯絡'};
  const fix={...note,expectedVersion:1,quote:'她換號碼了',statement:'媽媽換號碼了',reason:'更正'};
  const grant={id:'grant-mask',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const r=await f.open([call('remember',note),finish('好'),call('remember',fix),finish('好，改了')],'mask',{grant});
  await r.main.run('one','媽媽電話 0912-345-678。我在寫畢業專題。');
  assert.match(f.store.get('mom',f.memory).source.quote,/〔電話〕/);
  await r.main.run('two','她換號碼了');
  assert.equal(f.store.get('mom',f.memory).version,2);
  if(r.main.planInputRefresh({requestId:'three',revision:1,message:'我在寫什麼？'}))await r.main.amend();
  await r.main.close();
  let seen='';const later=await f.open([c=>{seen=JSON.stringify(c);return say('畢業專題。');}],'mask',{grant});
  const out=await later.main.run('three','我在寫什麼？');
  const history=JSON.parse(seen).messages.find(m=>m.role==='system').sections.work_history??'';
  assert.match(history,/畢業專題/);assert.doesNotMatch(history,/0912-345-678/);assert.doesNotMatch(history,/"blocking":true/);
  assert.equal(out.state,'answered');assert.doesNotMatch(out.message,/待確認/);
});

test('personal memory: a model note line written in Simplified is dropped too',async t=>{
  const f=setup(t),r=await f.open([say('好的。\n（记下了：周三会议）')]);
  assert.equal((await r.main.run('one','你好')).message,'好的。');
});

test('personal memory: the brief and recall say whose words each entry holds, and recall never repeats the brief',async t=>{
  const f=setup(t),access={scopes:['user:owner'],dataClasses:['private']};
  const write=(id,origin,statement)=>f.store.write('w-'+id,{id,expectedVersion:0,scope:'user:owner',kind:'fact',title:statement,statement,
    conditions:'行程',topics:['行程'],origin,status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:synthetic-'+id,hash:digest(id),quote:statement},reason:'r'},access);
  write('said','user-statement','我週三下午有專題會議');write('guess','assistant-inference','專題會議可能每週三固定');
  const brief=f.store.brief(access);
  assert.deepEqual(brief.map(b=>[b.id,b.by]).sort(),[['guess','Mira 記的'],['said','你說的']]);
  let note='';const r=await f.open([c=>{note=userText(c);return say('週三下午。');}]);
  await r.main.run('one','週三的專題會議幾點？');
  // Both entries are already in this conversation's brief, so the first turn attaches no recalled copy of them.
  assert.doesNotMatch(note,/可能相關的舊紀錄/);
  assert.match(f.store.recall(access,'專題會議').map(x=>x.by).join(),/你說的/);
});

test('personal memory: an unparsed tool call in the reply text is not delivered as the answer',async t=>{
  const f=setup(t),r=await f.open([say('<tool_call>\n{"name":"find_memories","arguments":{}}\n</tool_call>')]);
  const out=await r.main.run('one','你好');
  assert.notEqual(out.state,'answered');assert.doesNotMatch(out.message??'',/tool_call/);
});

test('personal memory: a title edit keeps the reminder anchored to when the words were said, a rewrite starts again',t=>{
  const f=setup(t),access={scopes:['user:owner'],dataClasses:['private']},real=Date.now,then=real()-2*86_400_000;
  Date.now=()=>then;
  try{f.store.write('w1',{id:'meet',expectedVersion:0,scope:'user:owner',kind:'fact',title:'開會',statement:'明天下午開會',
    conditions:'行程',topics:['行程'],origin:'user-statement',status:'active',dataClass:'private',
    source:{kind:'user-message',ref:'input:synthetic',hash:digest('明天下午開會'),quote:'明天下午開會'},reason:'r'},access);}finally{Date.now=real;}
  f.store.ownerEdit('e1','meet',{title:'專題開會'},access,1);
  assert.equal(f.store.reminderSources(access)[0].capturedAt,then);
  f.store.ownerEdit('e2','meet',{statement:'後天下午開會'},access,2);
  assert.ok(f.store.reminderSources(access)[0].capturedAt>then);
});

test('personal memory: a password written in Chinese is never stored, a question about one is fine',()=>{
  for(const s of ['家裡 Wi-Fi 密碼是 abc12345','銀行密碼：0000','PIN碼為 1234','驗證碼是 778899',
    // final review 2026-11-29
    '家裡 wifi 密碼 12345678','我的密碼改成 hunter2','帳號 kris 密碼 hunter2','密碼設為abc123','password is hunter2','PIN碼 1234','提款卡密碼 0000','我的密碼 abc123'])
    assert.throws(()=>personalText(s),/memory-sensitive-data/,s);
  for(const s of ['忘記密碼要找誰','密碼是什麼我也忘了','我要改密碼','提醒我密碼為了安全每三個月換一次','驗證碼是簡訊傳來的','我想用 password manager'])
    assert.equal(personalText(s),s);
  // Forgetting never fails: a retraction quote is masked, not refused.
  assert.equal(retractionQuote('忘掉我的電話 0912-345-678'),'忘掉我的電話 〔電話〕');
  assert.equal(retractionQuote('忘掉 Wi-Fi 密碼是 abc12345'),'〔已遮蔽〕');
});
