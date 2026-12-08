import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectCodexTrialWire, CODEX_TRIAL_LIMITS } from '../qualification/lib/codex-trial-preflight.mjs';

const fake = (body, repeats = 1, url = 'https://chatgpt.com/backend-api/codex/responses') =>
  async function* (model, context, options) {
    assert.equal(options.maxTokens, 2048); assert.equal(options.maxRetries, 0);
    assert.equal(options.transport, 'sse'); assert.equal(context.tools, undefined);
    assert.equal(options.serviceTier, 'default'); assert.equal(options.toolChoice, 'none');
    assert.equal(model.provider, 'openai-codex');
    for (let i = 0; i < repeats; i++) await options.fetch(url, { method: 'POST', body: JSON.stringify(body) });
    yield { type: 'error' };
  };

test('an SDK option is not a transmitted output cap', async () => {
  const r = await inspectCodexTrialWire(fake({ model: 'synthetic' }));
  assert.equal(r.ready, false); assert.equal(r.encodedMaxOutputTokens, null);
  assert.ok(r.warnings.includes('output-target-not-a-server-limit'));
  assert.deepEqual(r.reasons, ['subscription-only-billing-unverified']);
  assert.equal(r.limits.provider, 'openai-codex'); assert.equal(r.limits.outputControl, 'soft-target');
  assert.equal(r.liveInferenceCalls, 0); assert.equal(r.credentialsRead, false);
  assert.equal(r.trialCallsConsumed, 0); assert.equal(r.publicBudgetTouched, false);
  assert.ok(!JSON.stringify(r).includes('not-a-signature'));
});
test('a serialized limit alone does not prove server enforcement or subscription-only billing', async () => {
  const r = await inspectCodexTrialWire(fake({ max_output_tokens: 2048 }));
  assert.equal(r.encodedMaxOutputTokens, 2048);
  assert.equal(r.serverOutputLimitVerified, false); assert.equal(r.ready, false);
  assert.deepEqual(r.reasons, ['subscription-only-billing-unverified']);
});
test('standard tier and disabled tools/storage are observed on the wire, not inferred from options', async () => {
  const missing = await inspectCodexTrialWire(fake({}));
  assert.equal(missing.standardTierEncoded, false); assert.equal(missing.storeDisabled, false);
  const r = await inspectCodexTrialWire(fake({ service_tier: 'default', tool_choice: 'none', store: false }));
  assert.equal(r.standardTierEncoded, true); assert.equal(r.encodedToolChoice, 'none');
  assert.equal(r.toolsOmitted, true); assert.equal(r.storeDisabled, true);
  assert.equal(r.subscriptionOnlyBillingVerified, false); assert.equal(r.ready, false);
});

test('an undecodable body is an incomplete probe, not evidence that a field was absent', async () => {
  const r = await inspectCodexTrialWire(async function* (_m, _c, o) {
    await o.fetch('https://chatgpt.com/backend-api/codex/responses', { method: 'POST', body: 'not-json' });
    yield { type: 'error' };
  });
  assert.equal(r.bodyDecoded, false); assert.ok(r.reasons.includes('offline-probe-incomplete'));
});

test('retries and substituted destinations never pass offline readiness', async () => {
  for (const stream of [fake({}, 2), fake({}, 1, 'https://openrouter.ai/api/v1/chat/completions')]) {
    const r = await inspectCodexTrialWire(stream);
    assert.equal(r.ready, false); assert.ok(r.reasons.includes('offline-probe-incomplete'));
  }
  assert.throws(() => { CODEX_TRIAL_LIMITS.maxCalls = 4; }, TypeError);
});
