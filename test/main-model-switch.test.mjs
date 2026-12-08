// The owner's Main selector reopens the same state with another model between host runs (owner 2026-11-30:
// 「先把日用設定搞好」). The stored conversation must then use the new model and keep its history.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';

test('a reopened conversation uses the newly selected Main model and keeps its history',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'mira-switch-'));
  const faux=fauxProvider({api:'main-test',models:[{id:'model-a'},{id:'model-b'}],tokensPerSecond:Infinity});
  const models=createModels();models.setProvider(faux.provider);
  const seen=[];const reply=text=>(context,_o,_s,model)=>{seen.push({model:model.id,context:JSON.stringify(context.messages)});return fauxAssistantMessage(text);};
  const open=(id,model)=>openMain({directory,workId:'work',models,sources:[],authorize:async()=>({apiKey:'test'}),
    grant:{id,provider:'faux',model,expiresAt:Date.now()+60000,maxCalls:10}});
  faux.setResponses([reply('記住了')]);
  let main=await open('grant-a','model-a');
  assert.equal((await main.run('one','暗號是藍鯨四十二')).state,'answered');await main.close();
  faux.setResponses([reply('藍鯨四十二')]);
  main=await open('grant-b','model-b');t.after(async()=>{await main.close();rmSync(directory,{recursive:true,force:true});});
  assert.equal((await main.run('two','暗號是什麼？')).message,'藍鯨四十二');
  assert.deepEqual(seen.map(s=>s.model),['model-a','model-b']);
  assert.match(seen[1].context,/藍鯨四十二/,'the second model sees the first turn');
});
