import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openMain} from '../src/runtime/main/main.ts';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
test('source receipts isolate repeated local task IDs and preserve exact replay',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mira-source-isolation-')),path=join(directory,'source.txt');
 t.after(()=>rmSync(directory,{recursive:true,force:true}));writeFileSync(path,'One admitted source');
 const faux=fauxProvider({api:'main-test',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
 const receipts=[];
 const responses=()=>[call('read_context',{id:'source'}),context=>{
  const result=context.messages.findLast(message=>message.role==='toolResult');assert.ok(!result.isError);
  const receipt=JSON.parse(result.content.find(block=>block.type==='text').text);receipts.push(receipt.receiptId);
  return fauxAssistantMessage(receipt.text);
 }];
 faux.setResponses([...responses(),...responses()]);
 const options={directory,models,authorize:async()=>({apiKey:'test'}),isolatedConversationStorage:true,
  grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:12},
  sources:[{id:'source',description:'Shared source',path}]};
 const outcomes=[];
 for(const workId of ['work-a','work-b']){const main=await openMain({...options,workId});
  try{outcomes.push(await main.run('read','Read the source'));}finally{await main.close();}}
 assert.deepEqual(outcomes.map(outcome=>outcome.state),['answered','answered']);assert.equal(new Set(receipts).size,2);
 const calls=faux.state.callCount,reopened=await openMain({...options,workId:'work-a'});
 try{assert.deepEqual(await reopened.run('read','Read the source'),outcomes[0]);assert.equal(faux.state.callCount,calls);}
 finally{await reopened.close();}
});
