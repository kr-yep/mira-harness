import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {getCurrentTools} from '@earendil-works/pi-ai/utils/transcript';
import {openMain} from '../src/runtime/main/main.ts';
import {OpenRouterBudget} from '../src/runtime/usage/openrouter-budget.ts';
import {digest} from '../src/runtime/main/main-journal.ts';
import {createHash} from 'node:crypto';

/** sha256 of UTF-8 text (the content hash tests compare files with). */
const artifactHash=content=>createHash('sha256').update(content,'utf8').digest('hex');
export const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
export const finish=(message='done',evidence=[])=>fauxAssistantMessage(message);
export const lastResult=c=>JSON.parse(c.messages.findLast(m=>m.role==='toolResult').content.find(b=>b.type==='text').text);
export async function setup(t,responses,extra={}){
 const dir=mkdtempSync(join(tmpdir(),'mira-main-test-'));const source=join(dir,'source.txt');writeFileSync(source,'current requirement: red\nsecond line');
 const faux=fauxProvider({api:'main-test',tokensPerSecond:Infinity});faux.setResponses(responses);
 const models=createModels();models.setProvider(faux.provider);
 const options={directory:dir,workId:'work',models,authorize:async()=>({apiKey:'test'}),
  grant:{id:'test',provider:'faux',model:'faux-1',expiresAt:Date.now()+1800000,maxCalls:8},
  sources:[{id:'source',description:'User-selected requirement',path:source}],...extra};
 let main=await openMain(options);
 t.after(async()=>{await main.close();assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep+'mira-main-test-'));rmSync(dir,{recursive:true,force:true});});
 return {dir,source,faux,options,get main(){return main;},async reopen(){await main.close();main=await openMain(options);}};
}
export {test,assert,mkdtempSync,writeFileSync,readFileSync,rmSync,join,resolve,sep,tmpdir,createModels,fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentTools,openMain,OpenRouterBudget,digest,artifactHash};
