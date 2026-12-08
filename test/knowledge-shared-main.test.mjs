import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const finish=receipt=>fauxAssistantMessage('checked-current');
const search=()=>call('knowledge_search',{datasetId:'shared',query:'海巡'});
async function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'mira-shared-main-')),workspace=join(root,'workspace');mkdirSync(workspace);
  writeFileSync(join(workspace,'source.md'),'海巡結果：原始版本甲。\n');writeFileSync(join(workspace,'other.md'),'獨立資料。\n');
  const faux=fauxProvider({api:'shared-main',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const options={directory:join(root,'state'),models,authorize:async()=>({apiKey:'test'}),sources:[],isolatedConversationStorage:true,
    project:{id:'same',profileHash:digest('same-project')},knowledge:{scope:'project'},
    grant:{id:'shared-main',provider:'faux',model:'faux-1',maxCalls:100,expiresAt:Date.now()+300000},
    workspace:{root:workspace,files:['source.md','other.md','out.md'],writablePaths:['out.md'],execution:'trusted-local',
      checks:[{id:'local',description:'local',executable:process.execPath,args:['--version'],timeoutMs:2000}]}};
  const mains=[];t.after(async()=>{for(const main of mains)await main.close();rmSync(root,{recursive:true,force:true});});
  return {root,workspace,faux,options,async open(workId,extra={}){const main=await openMain({...options,workId,...extra});mains.push(main);return main;}};
}
async function seed(f,main){
  f.faux.setResponses([call('knowledge_register',{datasetId:'shared',sourceId:'source',path:'source.md'}),search(),c=>{
    const r=last(c);assert.match(r.hits[0].text,/版本甲/);return finish(r.receiptId);}]);
  return main.run('seed','登錄這份已授權來源並核對原文。');
}
test('separate real Main works discover the shared catalog, cite without registering twice, and replay after reopen without inference',async t=>{
  const f=await fixture(t),a=await f.open('a');assert.equal((await seed(f,a)).state,'answered');
  const b=await f.open('b');let citation;
  f.faux.setResponses([call('knowledge_catalog',{}),c=>{const r=last(c);assert.equal(r.datasets[0].datasetId,'shared');return search();},
    c=>{const r=last(c);citation=r.hits[0];assert.match(citation.text,/版本甲/);return finish(r.receiptId);}]);
  const result=await b.run('read','請引用另一個工作已整理的海巡來源。');assert.equal(result.state,'answered');
  const store=join(f.options.directory,'.knowledge','projects',citation.projectId,'registry.json');
  assert.equal(JSON.parse(readFileSync(store,'utf8')).datasets.shared.source.revision,1);
  const count=f.faux.state.callCount;await b.close();const reopened=await f.open('b');
  assert.deepEqual(await reopened.run('read','請引用另一個工作已整理的海巡來源。'),result);assert.equal(f.faux.state.callCount,count);
});
test('unadmitted work cannot expose catalog/source metadata or poison the shared registry; project profiles remain isolated',async t=>{
  const f=await fixture(t),a=await f.open('a');await seed(f,a);
  const b=await f.open('narrow',{workspace:{...f.options.workspace,files:['other.md','out.md']}});
  f.faux.setResponses([call('knowledge_catalog',{}),c=>{assert.deepEqual(last(c).datasets,[]);return search();},c=>{
    assert.equal(last(c).noAnswer,true);return finish(last(c).receiptId);}]);
  assert.equal((await b.run('denied','不擴張本工作來源權限。')).state,'answered');
  assert.equal(a.receipt('seed').outcome.state,'answered');
  const foreign=await f.open('foreign',{project:{id:'same',profileHash:digest('different-profile')}});
  f.faux.setResponses([search(),c=>{assert.equal(last(c).noAnswer,true);return finish(last(c).receiptId);}]);
  assert.equal((await foreign.run('isolated','不沿用其他權限版本來源。')).state,'answered');
});
test('legacy work-local sources remain separate and opt-in cannot silently change an existing work profile',async t=>{
  const f=await fixture(t),legacy=await f.open('legacy',{knowledge:undefined});await seed(f,legacy);await legacy.close();
  
  const shared=await f.open('new-shared');f.faux.setResponses([search(),c=>{assert.equal(last(c).noAnswer,true);return finish(last(c).receiptId);}]);
  assert.equal((await shared.run('empty','不得自動搬移舊工作來源。')).state,'answered');
});
