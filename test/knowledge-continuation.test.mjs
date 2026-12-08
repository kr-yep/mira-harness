import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,fauxText} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
const last=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
const finish=(message,evidence=[],state='answered')=>fauxAssistantMessage(message);
const old='51次completed',corrected='52次corrected';
const reg=(sourceId,path=sourceId+'.txt')=>call('knowledge_register',{datasetId:'d',sourceId,path});
const search=()=>call('knowledge_search',{datasetId:'d',sourceIds:['a'],query:'記憶'});
const seed=[reg('a'),reg('b'),reg('c'),search(),c=>finish(old+'：'+last(c).hits[0].text,[last(c).receiptId])];
async function fixture(t){
 const root=mkdtempSync(join(tmpdir(),'mira-knowledge-cont-')),workspace=join(root,'workspace');mkdirSync(workspace);
 for(const [name,text] of Object.entries({'a.txt':'記憶驗收 '+old+'。\n','b.txt':'另一筆 B。\n','c.txt':'另一筆 C。\n','a2.txt':'記憶驗收 '+corrected+'。\n'}))writeFileSync(join(workspace,name),text);
 const faux=fauxProvider({api:'knowledge-continuation',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const config={directory:join(root,'main'),workId:'work',models,authorize:async()=>({apiKey:'test'}),sources:[],
  grant:{id:'test',provider:'faux',model:'faux-1',maxCalls:100,expiresAt:Date.now()+180000},
  workspace:{root:workspace,files:['a.txt','a2.txt','b.txt','c.txt','output.md'],writablePaths:['output.md'],execution:'trusted-local',
   checks:[{id:'local',description:'offline artifact check',executable:process.execPath,args:['-e','process.exit(0)'],timeoutMs:2000}]}};
 let service,lastMain;const options={inboxFile:join(root,'inbox.sqlite'),openWork:async()=>{lastMain=await openMain(config);return lastMain;}};
 service=new MainService(options);t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true});});
 return {root,workspace,config,faux,get main(){return lastMain;},get service(){return service;},async reopen(){await service.close();service=new MainService(options);},
  async send(id,message='Keep all work local; use only current sources.',revision){const item=await service.submit('chat',id,'work',message,revision);await service.waitForIdle();return item.outcome?item:service.inbox.get(item.id);},
  async amend(){await service.close();const m=await openMain(config);await m.amend();await m.close();service=new MainService(options);}};
}
function currentAnswer(seen,noAnswer=false){return c=>{seen.push(JSON.stringify(c));const r=last(c);return finish(noAnswer?'No current answer':corrected,[r.receiptId]);};}
test('A then B then C then search formally delivers; exact reopened input uses zero additional calls',async t=>{
 const f=await fixture(t);f.faux.setResponses(seed);const first=await f.send('seed');assert.equal(first.state,'answered');assert.match(first.outcome.message,/51次completed/);
 const count=f.faux.state.callCount;assert.equal(count,5);await f.reopen();assert.deepEqual((await f.send('seed',first.message,first.binding.revision)).outcome,first.outcome);
 assert.equal(f.faux.state.callCount,count);
});
test('cached delivery fails closed on inconsistent or unfinished continuation phase without mutating the submitted input',async t=>{
 const f=await fixture(t);f.faux.setResponses(seed);const result=await f.send('seed'),stored=f.service.inbox.get(result.id),calls=f.faux.state.callCount;
 const original=f.main.continuationPhase;
 for(const phase of [()=>{throw Error('invalid-continuation-chain');},()=>({...original(result.id,result.binding.revision,result.message),revision:2,requestId:'unfinished'})]){
  f.main.continuationPhase=phase;
  assert.equal((await f.service.submit('chat','seed','work',result.message,result.binding.revision)).state,'blocked');
  assert.deepEqual(f.service.inbox.get(result.id),stored);assert.equal(f.faux.state.callCount,calls);
 }
 f.main.continuationPhase=original;assert.equal((await f.service.submit('chat','seed','work',result.message,result.binding.revision)).state,'answered');
});
