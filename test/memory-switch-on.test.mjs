import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';

const say=text=>fauxAssistantMessage(text,{stopReason:'stop'});

// Owner 2026-11-30: turning memory on for the daily host must not cut off conversations that were held without memory.
for(const amend of [false,true])test(`switching memory on keeps a conversation held without memory${amend?' (new revision)':''}`,async t=>{
  const root=mkdtempSync(join(tmpdir(),'mira-switch-')),opened=[];
  t.after(async()=>{for(const main of opened)await main.close().catch(()=>{});assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep+'mira-switch-'));rmSync(root,{recursive:true,force:true});});
  const memory={file:join(root,'memory','memory.sqlite'),scopes:['user:owner'],dataClasses:['private'],personal:true};
  const grant={id:'grant-w',provider:'faux',model:'faux-1',expiresAt:Date.now()+60000,maxCalls:15};
  const open=async(responses,extra)=>{const faux=fauxProvider({api:'switch-'+opened.length,tokensPerSecond:Infinity});faux.setResponses(responses);
    const models=createModels();models.setProvider(faux.provider);
    const main=await openMain({directory:join(root,'work'),workId:'w',models,authorize:async()=>({apiKey:'test'}),sources:[],grant,...extra});opened.push(main);return main;};
  const first=await open([say('紅茶比較好，因為你說過怕苦。')],{});
  assert.equal((await first.run('one','紅茶還是綠茶？')).state,'answered');
  if(amend)await first.amend();
  await first.close();opened.length=0;
  let seen;
  const again=await open([c=>{seen=JSON.stringify(c.messages);return say('因為綠茶比較苦。');}],{memory});
  assert.equal((await again.run('two','為什麼？')).state,'answered');
  assert.match(seen,/紅茶還是綠茶/,'the earlier user turn is still in context');
  assert.match(seen,/紅茶比較好/,'the earlier reply is still in context');
});
