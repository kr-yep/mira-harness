import test from 'node:test';import assert from 'node:assert/strict';
import {piAnthropicMainConnection} from '../src/runtime/providers/pi-anthropic-main.ts';
test('Anthropic Main authenticates only through exact Pi OAuth and hides credential diagnostics',async()=>{
  let calls=0;
  const c=piAnthropicMainConnection('unused',undefined,async args=>{calls++;
    assert.deepEqual(args,['auth','check','--provider','anthropic','--model','claude-opus-5-5','--json','--credentials']);
    return {stdout:JSON.stringify({status:'ready',provider:'anthropic',authType:'oauth',credentials:'sk-ant-oat-synthetic-secret'})};
  });
  assert.equal(calls,0);assert.deepEqual(await c.authorize(),{apiKey:'sk-ant-oat-synthetic-secret'});assert.equal(calls,1);
  for(const value of [{status:'ready',provider:'anthropic',authType:'api_key',credentials:'secret'},
    {status:'ready',provider:'openai-codex',authType:'oauth',credentials:'secret'},
    {status:'ready',provider:'anthropic',authType:'oauth',credentials:'sk-ant-api-key'},
    {status:'ready',provider:'anthropic',authType:'oauth',credentials:'bad\nsecret'},{}]){
    const invalid=piAnthropicMainConnection('unused',undefined,async()=>({stdout:JSON.stringify(value)}));
    await assert.rejects(invalid.authorize(),e=>e.message==='pi-anthropic-main-oauth-unavailable');
  }
  const thrown=piAnthropicMainConnection('unused',undefined,async()=>{throw Error('credential-bearing-stderr');});
  await assert.rejects(thrown.authorize(),e=>e.message==='pi-anthropic-main-oauth-unavailable');
});
test('Anthropic auth checks the selected exact Main model without changing the accounting grant or falling back',async()=>{
  const seen=[];
  for(const model of ['claude-sonnet-5-5','claude-opus-5-5']){
    const c=piAnthropicMainConnection('unused',model,async args=>{seen.push(args);
      return {stdout:JSON.stringify({status:'ready',provider:'anthropic',authType:'oauth',credentials:'sk-ant-oat-synthetic-secret'})};
    });
    assert.equal(seen.length,model==='claude-sonnet-5-5'?0:1);
    await c.authorize();assert.equal(seen.at(-1)[5],model);
    assert.deepEqual(c.models.getModel('anthropic',model).allowedFallbackModels??[],[]);
  }
  let executed=false;
  for(const model of ['sonnet','opus','gpt-6.1-sol','claude-missing-model','',null])
    assert.throws(()=>piAnthropicMainConnection('unused',model,async()=>{executed=true;return {stdout:''};}),/main-model-not-in-installed-catalog/);
  assert.equal(executed,false);
});
