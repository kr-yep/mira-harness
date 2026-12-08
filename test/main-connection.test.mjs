import test from 'node:test';
import assert from 'node:assert/strict';
import {createMainConnection} from '../src/runtime/providers/main-connection.ts';
test('passive Main connection exposes the installed Pi catalog and separates host tools/session from inference',()=>{
  const connection=createMainConnection({provider:'openai-codex',piCli:'unavailable-but-not-executed-cli.js'});
  assert.ok(connection.models.getModel('openai-codex','gpt-6.1-sol'));
  assert.equal(typeof connection.authorize,'function');assert.equal(connection.route.kind,'model-gateway');
  assert.equal(connection.route.tools,'host-registry');assert.equal(connection.route.conversation,'host-durable');
  assert.equal(connection.route.metering,'per-inference');assert.equal(connection.route.paidFallback,false);
  assert.equal(Object.isFrozen(connection.route),true);
});
test('CLI worker and unimplemented provider routes cannot silently become a Main connection or paid fallback',()=>{
  for(const provider of ['agy','google','openai',''])
    assert.throws(()=>createMainConnection({provider,piCli:'unused.js'}),/configured-pi-subscription/);
  // OpenRouter is a paid Main only with the owner's monthly ledger (2026-12-07); never without it.
  assert.throws(()=>createMainConnection({provider:'openrouter',piCli:'unused.js'}),/openrouter-main-budget-required/);
  assert.throws(()=>createMainConnection({provider:'openai-codex',piCli:''}),/host-path-required/);
});
test('Anthropic Main uses an independent passive Pi connection, never the OpenAI catalog',()=>{
  const c=createMainConnection({provider:'anthropic',piCli:'not-executed.js'});
  assert.equal(c.route.provider,'anthropic');assert.equal(c.route.paidFallback,false);
  assert.ok(c.models.getModel('anthropic','claude-opus-5-5'));
  assert.equal(c.models.getModel('openai-codex','gpt-6.1-sol'),undefined);
  assert.ok(createMainConnection({provider:'anthropic',piCli:'not-executed.js',model:'claude-sonnet-5-5'}).models.getModel('anthropic','claude-sonnet-5-5'));
  assert.throws(()=>createMainConnection({provider:'anthropic',piCli:'not-executed.js',model:'sonnet'}),/main-model-not-in-installed-catalog/);
});
test('local Main factory requires an explicit pinned profile and has no Pi dependency',()=>{
  const localMain={baseUrl:'http://127.0.0.1:8818/v1',model:'Qwen3.8-27B',contextWindow:32768,maxTokens:4096,reasoning:'none'};
  const c=createMainConnection({provider:'local-openai',localMain});
  assert.equal(c.route.provider,'local-openai');assert.ok(c.models.getModel('local-openai',localMain.model));
  assert.match(c.configIdentity,/^[a-f0-9]{64}$/);
  assert.throws(()=>createMainConnection({provider:'local-openai'}),/invalid-local-main-config/);
  assert.throws(()=>createMainConnection({provider:'openai-codex',piCli:'unused',localMain}),/provider-mismatch/);
});
