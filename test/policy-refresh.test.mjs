import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {loadAgentPolicy} from '../src/runtime/main/agent-policy.ts';
const finish=message=>fauxAssistantMessage(message);

async function setup(t){
  const directory=mkdtempSync(join(tmpdir(),'mira-policy-refresh-')),handles=[];
  const faux=fauxProvider({api:'policy-refresh-test',tokensPerSecond:Infinity}),models=createModels();models.setProvider(faux.provider);
  const options={directory,models,sources:[],authorize:async()=>({apiKey:'test'}),isolatedConversationStorage:true,
    grant:{id:'test',provider:'faux',model:'faux-1',maxCalls:8,expiresAt:Date.now()+60000}};
  const open=async workId=>{const main=await openMain({...options,workId});handles.push(main);return main;};
  const service=new MainService({inboxFile:join(directory,'service.sqlite'),openWork:open});
  t.after(async()=>{await service.close();for(const main of handles)await main.close();rmSync(directory,{recursive:true,force:true});});
  return {faux,open,service};
}
