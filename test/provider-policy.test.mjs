import test from 'node:test';import assert from 'node:assert/strict';
import {validateDisabledProviders,providerAllowed,agyModelAllowed,routerModelAllowed} from '../src/runtime/usage/provider-policy.ts';
test('temporary OpenAI conservation policy blocks direct, CLI and brokered OpenAI routes',()=>{
  assert.equal(validateDisabledProviders(undefined),undefined);const policy=validateDisabledProviders(['openai']);
  for(const invalid of [[],['anthropic'],['openai','openai'],'openai'])assert.throws(()=>validateDisabledProviders(invalid),/invalid-disabled/);
  for(const provider of ['openai','openai-codex','azure-openai','openai-responses'])assert.equal(providerAllowed(policy,provider),false);
  for(const provider of ['anthropic','google','local-openai'])assert.equal(providerAllowed(policy,provider),true);
  for(const model of ['gpt-6.1-sol','o3','unknown'])assert.equal(agyModelAllowed(policy,model),false);
  for(const model of ['gemini-3.8-flash-high','claude-opus-5-5-high'])assert.equal(agyModelAllowed(policy,model),true);
  for(const route of [{modelId:'openai/gpt-6.1-sol',upstream:'openai'},
    {modelId:'openrouter/auto',upstream:'unknown'},{modelId:'alias/model',upstream:'openai/default'}])assert.equal(routerModelAllowed(policy,route),false);
  assert.equal(routerModelAllowed(policy,{modelId:'nvidia/nemotron-3-super-120b-a12b:free',upstream:'nvidia'}),true);
});
