import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {createRegistry} from '@earendil-works/pi-durable';
import {cacheStablePolicy,durableContextProjection,projectCacheStableContext,projectDurableContext,projectPressureContext,readDurableToolOutput,resolveContextProjectionPolicy} from '../src/runtime/context/context-projection.ts';
import {localContextBudget} from '../src/runtime/providers/local-context-budget.ts';
import {MainJournal} from '../src/runtime/main/main-journal.ts';
import {openMain} from '../src/runtime/main/main.ts';
import {DocumentTools} from '../src/runtime/documents/document-tools.ts';
import {documentFixture,project} from './document-tools.test.mjs';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const finish=()=>fauxAssistantMessage('Reviewed available history');
function round(id,name='read_files',text='content '.repeat(1000),args={path:'code.txt'},extra={}){
 return [{role:'assistant',content:[{type:'toolCall',id,name,arguments:args}],timestamp:1},
  {role:'toolResult',toolCallId:id,toolName:name,content:[{type:'text',text}],timestamp:2,isError:false,...extra}];
}
const tail=()=>['one','two','three'].flatMap(id=>round(id,'read_files','recent '+id));
test('document receipt payloads remain exact beyond three rounds while generic partners still project and recall',()=>{
 const document=round('document','read_document_page','ORIGINAL DOCUMENT🙂\r\n'.repeat(600),{documentId:'document-source',pageNo:1},
  {details:{documentReceiptId:'document-evidence-host-bound'}});
 const generic=round('generic','read_files','GENERIC PARTNER\r\n'.repeat(700));
 const group=[{...document[0],content:[...document[0].content,...generic[0].content]},document[1],generic[1]];
 const messages=[...group,...tail(),...round('fourth','read_files','fourth')],original=structuredClone(messages);
 for(const recentGroups of [1,3]){
  const projected=projectDurableContext('documents:1',messages,recentGroups);
  assert.deepEqual(projected.messages[1],document[1]);assert.equal(projected.stats.archivedOutputs,1);
  const marker=JSON.parse(projected.messages[2].content[0].text);assert.equal(marker.kind,'earlier-tool-output');
  assert.equal(readDurableToolOutput('documents:1',messages,{ref:marker.ref,limit:8000}).text,generic[1].content[0].text.slice(0,8000));
  assert.deepEqual(messages,original);
 }
 const image=round('image','view_document_page','Original page',{documentId:'document-source',pageNo:1},
  {details:{documentReceiptId:'document-evidence-image'}});image[1].content.push({type:'image',mimeType:'image/png',data:'iVBORw0KGgo='});
 assert.deepEqual(projectDurableContext('documents:1',[...image,...tail(),...round('later')]).messages[1],image[1]);
});
test('pressure projection preserves document receipts verbatim and reports a hard-cap stop instead of fabricating references',async()=>{
 const doc=round('document','read_document_page','PROTECTED DOCUMENT '.repeat(1000),{},
  {details:{documentReceiptId:'document-evidence-host-bound'}}),messages=[...doc,...tail(),...round('last','read_files','last')];
 const budget=localContextBudget(32768,4096,'a'.repeat(64));let preparations=0;
 await assert.rejects(projectPressureContext('documents:1',messages,{budget,count:async context=>{
  preparations++;assert.deepEqual(context.messages[1],doc[1]);return 40000;
 }}),error=>{assert.equal(error.capacity.state,'blocked');assert.equal(error.stats.archivedOutputs,0);return true;});
 assert.equal(preparations,1);assert.deepEqual(projectDurableContext('documents:1',messages).messages,messages);
});
test('pressure projection retains full low-pressure bodies, then selects the least destructive target or hard fit',async()=>{
 const messages=['a','b','c','d'].flatMap(id=>round(id,'read_files',('BODY_'+id+'🙂\r\n').repeat(800)));
 const original=structuredClone(messages),budget=localContextBudget(32768,4096,'a'.repeat(64));
 for(const [counts,selection,archived,preparations] of [
  [[20000],'full',0,1],[[30000,24000],'recent3',1,2],[[32000,28000,24000],'recent1',3,3],
  [[30000,26000,25000],'recent3',1,3],[[26000,25000,25000],'full',0,3]]){
  let index=0;const counted=[];
  const result=await projectPressureContext('pressure',messages,{budget,count:async c=>{counted.push(c.messages);return counts[index++];}});
  assert.equal(index,preparations);assert.equal(result.stats.pressure.counterPreparations,preparations);
  assert.equal(result.stats.pressure.fullInputTokens,counts[0]);assert.equal(result.stats.pressure.selectedProjection,selection);
  assert.equal(result.stats.archivedOutputs,archived);assert.equal(result.stats.extraInferenceCalls,0);
  assert.equal(result.stats.capacity.extraInferenceCalls,0);assert.deepEqual(counted[0],messages);
  assert.ok(counted.some(c=>JSON.stringify(c)===JSON.stringify(result.messages)));assert.deepEqual(messages,original);
  if(selection==='full')assert.deepEqual(result.messages,messages);
  else{const marker=JSON.parse(result.messages[1].content[0].text);assert.equal(marker.kind,'earlier-tool-output');
   assert.equal(readDurableToolOutput('pressure',messages,{ref:marker.ref,limit:8000}).text,messages[1].content[0].text);}
 }
});
test('blocked pressure compacts small active outputs and older thinking with exact mira_memory recall',async()=>{
 const scope='conversation:pressure:1',system={role:'system',content:'Rules',timestamp:0};
 const previous=[{role:'user',content:'Earlier turn',timestamp:1},fauxAssistantMessage('Earlier answer')];
 previous[1].content.unshift({type:'thinking',thinking:'Earlier thinking'});
 const owner={role:'user',content:'Inspect evidence',timestamp:3};
 const thinking={type:'thinking',thinking:'private reasoning '.repeat(28)};
 const small=Array.from({length:112},(_,i)=>round(`small-${i}`,'read_files',`body ${i}\r\n`+'甲'.repeat(263)));
 for(const [i,[assistant]] of small.entries())assistant.content.unshift(thinking,{type:'text',text:`Finding ${i}`});
 const large=['old-large','another-large','recent-large'].map(id=>round(id,'read_files','large '.repeat(750)));
 const error=round('error','read_files','error '.repeat(135),{},{isError:true});
 const rule=round('rule','read_files','rule '.repeat(170),{path:'docs/AGENTS.md'});
 const receipt=round('receipt','read_document_page','receipt '.repeat(100),{},{details:{documentReceiptId:'receipt-1'}});
 const short=round('short','read_files','甲'.repeat(85)); // 255 UTF-8 bytes
 const latest=round('latest','read_files','latest '.repeat(115));
 latest[0].content.unshift(thinking);
 const answer=fauxAssistantMessage([thinking,{type:'text',text:'Latest assistant message'}]);
 const messages=[system,...previous,owner,...large[0],...small.flat(),...large[1],...error,...rule,...receipt,...short,...large[2],...latest,answer];
 const originals=structuredClone(messages),budget=localContextBudget(32768,4096,'a'.repeat(64));
 const bytesAsTokens=c=>Math.ceil(Buffer.byteLength(JSON.stringify(c.messages))/3);
 for(const turnBoundary of [false,true]){
  const registry=createRegistry();
  registry.install(durableContextProjection({binding:{workId:'pressure',revision:1},turnBoundary,guard(){},readMessages:async()=>messages}));
  const {tool:memory}=registry.snapshot().tools().find(({tool})=>tool.name==='mira_memory');
  const counts=[];
  const selected=await projectPressureContext(scope,messages,{budget,count:async c=>{
   const tokens=bytesAsTokens(c);counts.push(tokens);return tokens;
  }},[],turnBoundary?{events:[],taskId:'pressure',accept:()=>assert.fail('no older turn needs a cut')}:undefined);
  assert.equal(selected.stats.pressure.selectedProjection,'active-turn-compacted');
  assert.deepEqual(counts.map(n=>n>budget.hardInputCap),[true,true,true,false]);
  assert.equal(selected.stats.archivedOutputs,small.length+large.length);
  for(const protectedMessage of [system,...previous,owner,error[1],rule[1],receipt[1],short[1],...latest,answer]){
   assert.deepEqual(selected.messages[messages.indexOf(protectedMessage)],protectedMessage);
  }
  for(const [i,message] of messages.entries()){
   if(i<=messages.indexOf(owner)||message.role!=='assistant'||message===latest[0]||message===answer)continue;
   assert.deepEqual(selected.messages[i].content,message.content.filter(b=>b.type!=='thinking'));
  }
  for(const [,result] of [...small,...large]){
   const marker=JSON.parse(selected.messages[messages.indexOf(result)].content[0].text);
   assert.equal(marker.kind,'earlier-tool-output');
   const recalled=await memory.execute({action:'read',ref:marker.ref});
   assert.equal(JSON.parse(recalled.output[0].text).text,result.content[0].text);
  }
 }
 assert.deepEqual(messages,originals);
});
test('pressure projection stops immediately on unknown counts and never clips over-limit protected evidence',async()=>{
 const budget=localContextBudget(32768,4096,'a'.repeat(64)),messages=['a','b','c','d'].flatMap(id=>round(id));
 let preparations=0;
 await assert.rejects(projectPressureContext('pressure',messages,{budget,count:async()=>{if(++preparations===2)throw Error('offline');return 30000;}}),error=>{
  assert.equal(error.capacity.state,'unavailable');assert.equal(error.stats.pressure.counterPreparations,2);
  assert.equal(error.stats.pressure.fullInputTokens,30000);return true;
 });assert.equal(preparations,2);
 const protectedMessages=[...round('source','read_context'),...round('error','read_files',undefined,undefined,{isError:true}),...tail()];
 preparations=0;await assert.rejects(projectPressureContext('pressure',protectedMessages,{budget,count:async()=>{preparations++;return 30000;}}),error=>{
  assert.equal(error.capacity.state,'blocked');assert.equal(error.stats.archivedOutputs,0);return true;
 });assert.equal(preparations,1);
 preparations=0;await assert.rejects(projectPressureContext('pressure',messages,{budget,count:async()=>{preparations++;return 30000;}}),error=>{
  assert.equal(error.capacity.state,'blocked');assert.equal(error.stats.pressure.counterPreparations,3);return true;
 });assert.equal(preparations,3);
});
test('a long plain conversation leaves out its oldest whole turns with an index instead of blocking',async()=>{
 // Ablation 2026-11-30: a 45-turn chat blocked from turn 32; plain owner messages and replies had nothing to archive.
 const budget=localContextBudget(32768,4096,'a'.repeat(64));
 const turns=Array.from({length:12},(_,i)=>({source:'input:conversation:w:1:r'+i,message:'第 '+i+' 批紀錄 '+'資料'.repeat(1500)}));
 const messages=turns.flatMap((t,i)=>[{role:'user',content:[{type:'text',text:t.message+'\n\n(time note)'}],timestamp:i},
  {role:'assistant',content:[{type:'text',text:'第 '+i+' 批重點'+'摘要'.repeat(400)}],timestamp:i}]);
 const original=structuredClone(messages);
 const count=async c=>2000+Math.round(Buffer.byteLength(JSON.stringify(c.messages))/3);
 const full=await count({messages});assert.ok(full>27648,'the whole conversation is over the cap: '+full);
 const result=await projectPressureContext('chat',messages,{budget,count},turns);
 assert.equal(result.stats.pressure.selectedProjection,'older-turns-indexed');
 const omitted=result.stats.pressure.omittedTurns;assert.ok(omitted>0&&omitted<12,String(omitted));
 assert.ok(result.stats.capacity.state!=='blocked');assert.ok(await count({messages:result.messages})<=budget.targetInputTokens+2000);
 const first=result.messages[0];assert.equal(first.role,'user');
 const index=first.content[0].text;assert.match(index,/find_work_history/);assert.match(index,/read_work_turn/);
 for(const t of turns.slice(0,omitted))assert.ok(index.includes(t.source),t.source);
 assert.ok(!index.includes(turns[omitted].source),'kept turns are not listed');
 assert.equal(first.content[1].text,messages[2*omitted].content[0].text,'the first kept owner message follows the index unchanged');
 assert.deepEqual(result.messages.slice(1),messages.slice(2*omitted+1),'kept turns are exact');
 assert.deepEqual(messages,original,'the stored conversation is not changed');
 // A current message that alone exceeds the cap still stops, with nothing sent.
 const huge=[{role:'user',content:[{type:'text',text:turns[0].message.repeat(20)}],timestamp:0}];
 await assert.rejects(projectPressureContext('chat',huge,{budget,count},[turns[0]]),error=>error.capacity.state==='blocked');
});

test('schema 5 pressure strategy is pinned on new conversations while saved schema 2 and 3 remain fixed',()=>{
 const store=new Map(),journal={get:key=>store.get(key),fixed:(key,value)=>{assert.equal(store.has(key),false);store.set(key,value);}};
 const counter={budget:localContextBudget(65536,16384,'a'.repeat(64)),count:async()=>100};
 const options={journal,provider:'local-openai',model:'Qwen3.8-27B',counter,connectionProfile:'a'.repeat(64),newConversation:true};
 assert.equal(resolveContextProjectionPolicy({...options,key:'new'}),1);
 const policy=store.get('new'),bytes=JSON.stringify(policy);assert.equal(policy.schema,5);assert.equal(policy.strategy,'turn-boundary-pressure-v1');
 assert.equal(resolveContextProjectionPolicy({...options,key:'new',newConversation:false}),1);assert.equal(JSON.stringify(store.get('new')),bytes);
 const schema2={schema:2,recentGroups:1,budget:counter.budget};store.set('old',schema2);
 assert.equal(resolveContextProjectionPolicy({...options,key:'old',newConversation:false}),1);assert.equal(store.get('old'),schema2);
 const schema3={schema:3,strategy:'pressure-full-3-1',budget:counter.budget};store.set('old3',schema3);
 assert.equal(resolveContextProjectionPolicy({...options,key:'old3',newConversation:false}),1);assert.equal(store.get('old3'),schema3);
 for(const invalid of [{...policy,strategy:'pressure-1'}, {...policy,recentGroups:1}]){
  store.set('invalid',invalid);const before=JSON.stringify(invalid);
  assert.throws(()=>resolveContextProjectionPolicy({...options,key:'invalid'}),/invalid-/);assert.equal(JSON.stringify(store.get('invalid')),before);
 }
});
test('one recent group projects only older large successful outputs with exact Unicode and CRLF recall',()=>{
 const texts=['第一段🙂\r\n'.repeat(900),'Second\r\n資料🧪'.repeat(900)],latest=round('latest','read_files','LATEST '.repeat(1000));
 const messages=[{role:'user',content:'Keep this instruction.',timestamp:1},...round('first','read_files',texts[0]),
  ...round('second','read_files',texts[1]),...latest],original=structuredClone(messages);
 assert.equal(projectDurableContext('work:1',messages).stats.archivedOutputs,0);
 const projected=projectDurableContext('work:1',messages,1);
 assert.equal(projected.stats.archivedOutputs,2);assert.deepEqual(projected.messages.slice(-2),latest);
 assert.deepEqual(messages,original);assert.deepEqual(projected.messages[0],messages[0]);
 for(const [i,text] of texts.entries()){
  const marker=JSON.parse(projected.messages[2+i*2].content[0].text);assert.equal(marker.kind,'earlier-tool-output');
  let recalled='',offset=0;
  do{const page=readDurableToolOutput('work:1',messages,{ref:marker.ref,offset,limit:1800});recalled+=page.text;offset=page.nextOffset;}while(offset!==null);
  assert.equal(recalled,text);
 }
 assert.throws(()=>projectDurableContext('work:1',messages,2),/mira-invalid-projection/);
});
test('Durable adapter reuses exact Pi source projection and codepoint recall without mutating stored messages',()=>{
 const text='繁體🙂\r\nExact text. '.repeat(800),messages=[{role:'user',content:'Never delete. Keep the original conditions.',timestamp:1},...round('old','read_files',text),...tail()];
 const original=structuredClone(messages),p=projectDurableContext('work:1',messages),marker=JSON.parse(p.messages[2].content[0].text);
 assert.equal(marker.kind,'earlier-tool-output');assert.equal(p.stats.archivedOutputs,1);assert.ok(p.stats.savedBytes>10000);assert.equal(p.stats.extraInferenceCalls,0);
 assert.deepEqual(messages,original);assert.deepEqual(p.messages[0],messages[0]);assert.deepEqual(p.messages.slice(3),messages.slice(3));
 let output='',offset=0;
 do{const read=readDurableToolOutput('work:1',messages,{ref:marker.ref,offset,limit:8000});
  assert.ok(Buffer.byteLength(JSON.stringify(read))<=12000);output+=read.text;offset=read.nextOffset;
 }while(offset!==null);
 assert.equal(output,text);assert.equal(projectDurableContext('work:1',[...messages,...round('later')]).messages[2].content[0].text,p.messages[2].content[0].text);
 assert.throws(()=>readDurableToolOutput('other:1',messages,{ref:marker.ref}),/unavailable/);
 assert.throws(()=>readDurableToolOutput('work:2',messages,{ref:marker.ref}),/unavailable/);
});
test('errors, instructions, scoped context and multimodal or incomplete tool groups remain verbatim',()=>{
 const scenarios=[round('old','read_files',undefined,undefined,{isError:true}),round('old','read_files',undefined,{path:'AGENTS.md'}),
  ...['read_context','read_memory','read_lesson','read_conversation_turn','mira_memory'].map(name=>round('old',name)),
  round('old','read_files',undefined,undefined,{content:[{type:'text',text:'Long '.repeat(1200)},{type:'image',data:'fake',mimeType:'image/png'}]}),
  [round('old')[0],{...round('old')[1],toolCallId:'unmatched'}]];
 for(const prefix of scenarios)for(const recentGroups of [1,3]){
  const messages=[...prefix,...tail()];assert.deepEqual(projectDurableContext('work:1',messages,recentGroups).messages,messages);
 }
});
test('exact model policy persists across reload, preserves schema 1 and selects anew only for a new revision',t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-projection-policy-')),path=join(directory,'main.sqlite');
 const grant={id:'policy',provider:'local-openai',model:'Qwen3.8-27B',expiresAt:Date.now()+60000,maxCalls:1};
 let journal=new MainJournal(path,grant);
 t.after(()=>{journal.close();rmSync(directory,{recursive:true,force:true});});
 const select=(key,provider='local-openai',model='Qwen3.8-27B',newConversation=true)=>resolveContextProjectionPolicy({journal,key,provider,model,newConversation});
 assert.equal(select('revision:1'),1);assert.deepEqual(journal.get('revision:1'),{schema:1,recentGroups:1});
 journal.close();journal=new MainJournal(path,grant);
 assert.equal(select('revision:1','faux','other',false),1);
 journal.fixed('legacy:1',{schema:1});assert.equal(select('legacy:1'),3);assert.deepEqual(journal.get('legacy:1'),{schema:1});
 assert.equal(select('legacy:2'),1);
 assert.equal(select('unconfigured','local-openai','Qwen3.8-27B',false),undefined);assert.equal(journal.get('unconfigured'),undefined);
 for(const [i,provider,model] of [[1,'pi','Qwen3.8-27B'],[2,'local-openai','Qwen3.8-27B-other'],
  [3,'local-openai','qwen3.8-27b'],[4,'local-openai-other','Qwen3.8-27B'],[5,'faux','faux-1']]){
  assert.equal(select('other:'+i,provider,model),3);assert.deepEqual(journal.get('other:'+i),{schema:1,recentGroups:3});
 }
 const unreadCounter={get budget(){throw Error('wrong-provider-counter-read');},count(){throw Error('wrong-provider-counter-called');}};
 for(const [provider,model] of [['pi','Qwen3.8-27B'],['local-openai','other']]){
  assert.equal(resolveContextProjectionPolicy({journal,key:'isolated:'+provider,newConversation:true,provider,model,counter:unreadCounter}),3);
 }
 for(const [i,policy] of [null,[],1,{schema:2},{schema:1,recentGroups:0},{schema:1,recentGroups:2},
  {schema:1,recentGroups:'1'},{schema:1,recentGroups:null},{schema:1,recentGroups:1,extra:true}].entries()){
  const key='invalid:'+i;journal.fixed(key,policy);
  assert.throws(()=>select(key),/invalid-context-projection-policy/);assert.deepEqual(journal.get(key),policy);
 }
});
test('unknown, changed and oversized sources stay unavailable or unprojected instead of creating fake references',()=>{
 const messages=[...round('old'),...tail()],marker=JSON.parse(projectDurableContext('work:1',messages).messages[1].content[0].text);
 const changed=structuredClone(messages);changed[1].content[0].text+='changed';
 assert.throws(()=>readDurableToolOutput('work:1',changed,{ref:marker.ref}),/unavailable/);
 const oversized=[...round('big','read_files','x'.repeat(2000001)),...tail()];
 assert.equal(projectDurableContext('work:1',oversized).stats.archivedOutputs,0);
});
for(const recentGroups of [1,3])test(`real Main and Durable retain originals across restart, recall without rerunning the file read and reject old revision references (${recentGroups} recent groups)`,async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-durable-projection-')),workspace=join(directory,'workspace');mkdirSync(workspace);
 const files=['a.txt','b.txt','c.txt','d.txt'];for(const file of files)writeFileSync(join(workspace,file),file==='a.txt'?'ORIGINAL '.repeat(1200):file);
 const faux=fauxProvider({api:'context-projection',tokensPerSecond:0}),models=createModels();models.setProvider(faux.provider);
 const options={directory,workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[],
  grant:{id:'grant',provider:'faux',model:'faux-1',expiresAt:Date.now()+120000,maxCalls:12},
  workspace:{root:workspace,files,writablePaths:files,execution:'trusted-local',checks:[{id:'check',description:'fixture',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:1000}]}};
 let main=await openMain(options),ref,original;
 t.after(async()=>{await main.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-durable-projection-'));rmSync(directory,{recursive:true,force:true});});
 await main.close();
 const policyDb=new DatabaseSync(join(directory,'main.sqlite'));
 try{
  const row=policyDb.prepare('SELECT value FROM state WHERE key=?').get('context-projection-policy:conversation:work:1');
  assert.deepEqual(JSON.parse(row.value),{schema:1,recentGroups:3});
  // Exercise Main's persisted policy wiring independently of the selection helper.
  if(recentGroups===1)policyDb.prepare('UPDATE state SET value=? WHERE key=?').run(JSON.stringify({schema:1,recentGroups:1}),'context-projection-policy:conversation:work:1');
 }finally{policyDb.close();}
 main=await openMain(options);
 faux.setResponses([()=>call('read_files',{paths:['a.txt']}),context=>{
  original=context.messages.findLast(m=>m.role==='toolResult').content[0].text;return call('read_files',{paths:['b.txt']});
 },context=>{
  const first=context.messages.find(m=>m.role==='toolResult'&&m.toolName==='read_files').content[0].text;
  if(recentGroups===1)assert.equal(JSON.parse(first).kind,'earlier-tool-output');else assert.equal(first,original);
  return call('read_files',{paths:['c.txt']});
 },()=>call('read_files',{paths:['d.txt']}),context=>{
  const old=context.messages.find(m=>m.role==='toolResult'&&m.toolName==='read_files');const marker=JSON.parse(old.content[0].text);
  assert.equal(marker.kind,'earlier-tool-output');ref=marker.ref;assert.doesNotMatch(JSON.stringify(context),/ORIGINAL ORIGINAL/);
  writeFileSync(join(workspace,'a.txt'),'FILE_CHANGED_AFTER_READ');return call('mira_memory',{action:'read',ref,limit:8000});
 },context=>{
  const recalled=JSON.parse(context.messages.findLast(m=>m.role==='toolResult').content[0].text);
  assert.equal(recalled.text,[...original].slice(0,8000).join(''));assert.equal(recalled.nextOffset,8000);return finish();
 }]);
 assert.equal((await main.run('first','Inspect the four files; do not edit them.')).state,'answered');assert.equal(faux.state.callCount,6);
 assert.ok(main.status().contextProjection.stats.savedBytes>0);await main.close();main=await openMain(options);
 assert.equal((await main.run('first','Inspect the four files; do not edit them.')).state,'answered');assert.equal(faux.state.callCount,6);
 faux.setResponses([()=>call('mira_memory',{action:'read',ref,offset:8000,limit:8000}),context=>{
  const recalled=JSON.parse(context.messages.findLast(m=>m.role==='toolResult').content[0].text);
  assert.equal(recalled.text,[...original].slice(8000).join(''));assert.equal(recalled.nextOffset,null);return finish();
 }]);
 assert.equal((await main.run('second','Read the rest of the earlier output.')).state,'answered');assert.equal(faux.state.callCount,8);
 await main.amend();await main.close();main=await openMain(options);
 faux.setResponses([()=>call('mira_memory',{action:'read',ref}),context=>{
  assert.match(JSON.stringify(context.messages.at(-1)),/reference-unavailable/);return finish();
 }]);
 assert.equal((await main.run('third','Use the current work revision.')).state,'answered');assert.equal(faux.state.callCount,10);
});

test('an existing conversation without a projection policy stays on its original input path until a new revision',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-durable-projection-'));
 const faux=fauxProvider({api:'legacy-projection',tokensPerSecond:0}),models=createModels();models.setProvider(faux.provider);
 const options={directory,workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[],
  grant:{id:'legacy',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:3}};
 let main=await openMain(options);
 t.after(async()=>{await main.close();assert.ok(resolve(directory).startsWith(resolve(tmpdir())+sep+'mira-durable-projection-'));rmSync(directory,{recursive:true,force:true});});
 faux.setResponses([finish]);await main.run('first','Initial request');await main.close();
 const db=new DatabaseSync(join(directory,'main.sqlite'));
 try{db.prepare('DELETE FROM state WHERE key=?').run('context-projection-policy:conversation:work:1');}finally{db.close();}
 main=await openMain(options);assert.equal(main.status().contextProjection.enabled,false);
 assert.equal(main.status().resources.tools.includes('mira_memory'),false);
 assert.equal((await main.run('first','Initial request')).state,'answered');assert.equal(faux.state.callCount,1);
 await main.amend();await main.close();main=await openMain(options);
 assert.equal(main.status().contextProjection.enabled,true);assert.equal(main.status().resources.tools.includes('mira_memory'),true);
 assert.equal(main.status().calls.length,1);
});
const reported=(id,tokens,body='old '.repeat(4000))=>{
 const [assistant,result]=round(id,'read_files',body);
 return [{...assistant,usage:{input:tokens,output:10,cacheRead:0,cacheWrite:0}},result];
};
const stablePolicy=cacheStablePolicy(120000,20000);
test('cache-stable policy leaves every request a prefix of the next until it nears capacity',()=>{
 assert.deepEqual(stablePolicy,{schema:4,strategy:'cache-stable-high-water-v1',ceilingTokens:100000,triggerTokens:85000});
 const messages=['a','b','c','d','e','f'].flatMap((id,i)=>reported(id,10000+i*1000));
 for(let end=2;end<=messages.length;end+=2)
  assert.deepEqual(projectCacheStableContext('s',messages.slice(0,end),stablePolicy).messages,messages.slice(0,end));
 assert.notDeepEqual(projectDurableContext('s',messages,3).messages,messages);
});
test('cache-stable policy archives once at the trigger, then the view only grows and replay is identical',()=>{
 const messages=['a','b','c','d','e','f'].flatMap(id=>reported(id,10000));
 messages.push(...reported('g',90000));
 const after=['h','i','j','k'].flatMap(id=>reported(id,20000));
 const views=[];
 for(let end=messages.length;end<=messages.length+after.length;end+=2)
  views.push(projectCacheStableContext('s',[...messages,...after].slice(0,end),stablePolicy));
 const first=views[0];assert.ok(first.stats.archivedOutputs>0);assert.equal(first.stats.extraInferenceCalls,0);
 const marker=JSON.parse(first.messages[1].content[0].text);assert.equal(marker.kind,'earlier-tool-output');
 assert.equal(readDurableToolOutput('s',messages,{ref:marker.ref,limit:8000}).text,messages[1].content[0].text.slice(0,8000));
 for(const [index,view] of views.entries()){
  // Later rounds below the trigger keep the archived prefix byte-identical and archive nothing new.
  assert.deepEqual(view.messages.slice(0,first.messages.length),first.messages,`view ${index}`);
  assert.equal(view.stats.archivedOutputs,first.stats.archivedOutputs);
 }
 assert.deepEqual(projectCacheStableContext('s',messages,stablePolicy),first);
});
test('cache-stable policy skips a rewrite that would barely shrink the request, unless it is at the ceiling',()=>{
 const small=['a','b','c','d'].flatMap(id=>reported(id,90000,'tiny '.repeat(1000)));
 assert.deepEqual(projectCacheStableContext('s',small,stablePolicy).messages,small);
 const full=['a','b','c','d'].flatMap(id=>reported(id,110000,'tiny '.repeat(1000)));
 assert.ok(projectCacheStableContext('s',full,stablePolicy).stats.archivedOutputs>0);
});
test('cache-stable policy counts a large output appended since the last usage report, and keeps protected output',()=>{
 const memory=round('memory','mira_memory','MEMORY '.repeat(9000));
 const messages=[...memory,...['a','b','c'].flatMap(id=>reported(id,1000,'x'.repeat(40000))),...round('huge','read_files','y'.repeat(300000))];
 const selected=projectCacheStableContext('s',messages,stablePolicy);
 assert.ok(selected.stats.highWater>0);assert.deepEqual(selected.messages[1],memory[1]);
});
test('only new cache-priced conversations pin the cache-stable policy, and a pinned policy survives restart',()=>{
 const stored=new Map(),journal={get:key=>stored.get(key),fixed:(key,value)=>stored.set(key,value)};
 const base={journal,key:'p',newConversation:true,model:'m',contextWindow:200000,maxTokens:32000};
 assert.equal(resolveContextProjectionPolicy({...base,key:'faux',provider:'faux'}),3);assert.deepEqual(stored.get('faux'),{schema:1,recentGroups:3});
 assert.equal(resolveContextProjectionPolicy({...base,key:'old',provider:'anthropic',newConversation:false}),undefined);
 assert.equal(resolveContextProjectionPolicy({...base,provider:'anthropic'}),3);
 assert.deepEqual(stored.get('p'),{schema:4,strategy:'cache-stable-high-water-v1',ceilingTokens:168000,triggerTokens:142800});
 assert.equal(resolveContextProjectionPolicy({...base,provider:'anthropic',newConversation:false,contextWindow:1,maxTokens:1}),3);
 assert.deepEqual(stored.get('p').ceilingTokens,168000);
 
 stored.set('p',{schema:4,strategy:'cache-stable-high-water-v1',ceilingTokens:10,triggerTokens:20});
 assert.throws(()=>resolveContextProjectionPolicy({...base,provider:'anthropic',newConversation:false}),/invalid-context-projection-policy/);
 stored.set('wide',{schema:1,recentGroups:3});
 assert.equal(resolveContextProjectionPolicy({...base,key:'wide',provider:'anthropic',newConversation:false}),3);
 assert.deepEqual(stored.get('wide'),{schema:1,recentGroups:3});
});
