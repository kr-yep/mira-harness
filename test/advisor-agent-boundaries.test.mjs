import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {WorkAuthority} from '../src/runtime/main/work-authority.ts';
import {SubscriptionWorker} from '../src/runtime/delegation/subscription-worker.ts';
import {createAgentWorker,assertAgentModels} from '../src/runtime/delegation/agent-workers.ts';
import {NativeAdvisorWorker,advisorGrantPolicy} from '../scripts/advisor.mjs';

test('native advisor additions preserve thin child model, deadline and session boundaries',async()=>{
  const root=mkdtempSync(join(tmpdir(),'mira-advisor-agent-')),source=join(root,'source');mkdirSync(source);
  const authority=new WorkAuthority(':memory:');let advisor,agent;
  const grant={id:'native',provider:'anthropic',transport:'claude-cli',models:{'claude-opus-5-5':['xhigh']},
    expiresAt:Number.MAX_SAFE_INTEGER,maxCalls:1,maxConcurrent:1,timeoutMs:600000,deadlineProfile:'claude-advisor-long-v1'};
  const policy=advisorGrantPolicy(grant),never=async()=>{throw Error('no-model-call-authorized');};
  const config={route:'pi-agent',kind:'pi',executable:process.execPath,stateDir:join(root,'state'),
    grant:{id:'child',expiresAt:Number.MAX_SAFE_INTEGER,maxCalls:1,maxConcurrent:1,timeoutMs:600000,
      cwd:source,candidateWorkspace:{root:join(root,'candidate')},models:{'openai-codex/gpt-6.1-sol:medium':'openai'}}};
  const options={config,filename:join(root,'workers.sqlite'),authority,approve:()=>false,checks:[],settings:{}};
  try{
    advisor=new NativeAdvisorWorker(':memory:',authority,policy,()=>false,never);
    assert.equal(advisor.resources().maximumTimeoutMs,600000);
    assert.throws(()=>new SubscriptionWorker(':memory:',authority,policy,()=>false,never,Date.now,{agentModelIds:true}),/deadline-profile/);
    // A child keeps its own agy profile and provider/model:effort syntax after the shared type changes.
    agent=createAgentWorker(options);assert.equal(agent.resources().maximumTimeoutMs,600000);
    assert.throws(()=>createAgentWorker({...options,filename:':memory:',config:{...config,
      grant:{...config.grant,deadlineProfile:'claude-advisor-long-v1'}}}),/deadline-profile/);
    // Owner 2026-11-17 separately admitted exact native Fable 5.2 for product children.
    // This does not transfer the advisor deadline profile or release other Fable routes.
    const fable='claude-fable-5-2';
    assert.equal(advisorGrantPolicy({...grant,deadlineProfile:undefined,timeoutMs:180000,models:{[fable]:['high']}}).advisorPolicy.model,fable);
    assert.doesNotThrow(()=>assertAgentModels({...config,kind:'claude',route:'claude-agent',
      grant:{...config.grant,models:{[fable+':high']:'anthropic'}}}));
    assert.throws(()=>assertAgentModels({...config,kind:'claude',route:'claude-agent',
      grant:{...config.grant,models:{'claude-fable-5-1:high':'anthropic'}}}),/fable/);
    assert.throws(()=>assertAgentModels({...config,
      grant:{...config.grant,models:{['anthropic/'+fable+':high']:'anthropic'}}}),/fable/);
    assert.deepEqual(advisor.attempts(),[]);assert.deepEqual(agent.attempts(),[]);
  }finally{await agent?.shutdown();await advisor?.shutdown();authority.close();rmSync(root,{recursive:true,force:true});}
});
