import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModels,fauxProvider,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {openMain} from '../src/runtime/main/main.ts';
import {MainService} from '../src/runtime/main/main-service.ts';
import {handleServiceLine,observeService} from '../scripts/service.mjs';

function fixture(t,authorize=async()=>({apiKey:'test'})){
  const root=mkdtempSync(join(tmpdir(),'mira-service-cli-')),faux=fauxProvider({api:'service-cli',tokensPerSecond:Infinity});
  faux.setResponses(['first','second','third'].map(message=>fauxAssistantMessage(message)));
  const models=createModels();models.setProvider(faux.provider);
  const config={directory:join(root,'main'),workId:'work',models,authorize,sources:[],
    grant:{id:'bounded',provider:'faux',model:'faux-1',maxCalls:10,expiresAt:Date.now()+60000}};
  const service=new MainService({inboxFile:join(root,'service.sqlite'),openWork:()=>openMain(config)});
  const output=[],session={service,workId:'work',conversationId:'chat',cursor:0,output:value=>output.push(value)};
  t.after(async()=>{await service.close();rmSync(root,{recursive:true,force:true});});return {service,output,session,faux};
}
test('service CLI accepts input without waiting on Main and can stop it; queued input and history survive',async t=>{
  let entered;const started=new Promise(resolve=>entered=resolve);
  const f=fixture(t,signal=>{entered();return new Promise((resolve,reject)=>{
    const abort=()=>reject(Error('aborted'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  });});
  const unsubscribe=observeService(f.session);
  await handleServiceLine(f.session,' original with spaces ');await started;
  await handleServiceLine(f.session,'queued');assert.equal(f.service.inbox.list('work').length,2);
  await handleServiceLine(f.session,'/status');assert.match(f.output.at(-1),/執行中 1/);
  await handleServiceLine(f.session,'/stop');assert.equal(f.service.inbox.isPaused('work'),true);
  assert.deepEqual(f.service.inbox.list('work').map(item=>item.state),['queued','blocked']);
  await handleServiceLine(f.session,'/history');assert.match(f.output.at(-1),/ original with spaces /);
  assert.equal(f.faux.state.callCount,0);assert.equal(f.output.filter(line=>line.startsWith('Mira [blocked]')).length,1);
  unsubscribe();await f.service.close();assert.equal(await handleServiceLine(f.session,'/exit'),'exit');
});
test('a result is rendered while the next Main request is still waiting; observer errors cannot replay execution',async t=>{
  let entered,count=0;const secondStarted=new Promise(resolve=>entered=resolve);
  const f=fixture(t,signal=>{if(++count===1)return Promise.resolve({apiKey:'test'});
    entered();return new Promise((resolve,reject)=>{const abort=()=>reject(Error('aborted'));signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();});});
  const unsubscribe=observeService(f.session);f.service.subscribe(()=>{throw Error('disconnected observer');});
  await handleServiceLine(f.session,'first');await handleServiceLine(f.session,'second');await secondStarted;
  assert.ok(f.output.includes('Mira [answered]：first'));assert.equal(f.faux.state.callCount,1);
  assert.equal(f.service.inbox.list('work')[0].state,'running');
  unsubscribe();await f.service.stopWork('work');
  const restored=observeService(f.session);restored();assert.equal(f.output.filter(line=>line==='Mira [answered]：first').length,1);
});
test('ambiguous acceptance retry preserves its key even after another input; commands do not infer',async t=>{
  const f=fixture(t),submit=f.service.submit.bind(f.service);let failed=false;const attempts=[];
  f.service.submit=async(...args)=>{attempts.push(args);const result=await submit(...args);if(!failed){failed=true;throw Error('lost acknowledgement');}return result;};
  await handleServiceLine(f.session,'ambiguous');await handleServiceLine(f.session,'different');await handleServiceLine(f.session,'ambiguous');
  await f.service.waitForIdle();assert.equal(attempts[0][1],attempts[2][1]);
  assert.equal(f.service.inbox.list('work').length,2);assert.equal(f.faux.state.callCount,2);
  for(const command of ['/status','/history','/recover','/unknown','/reconcile'])await handleServiceLine(f.session,command);
  assert.equal(f.faux.state.callCount,2);
});
