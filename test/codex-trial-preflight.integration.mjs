import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// Runs the installed, real pi-ai encoder with fake auth and a local HTTP stub.
// No real model result, private conversation, credential store, or API request.
test('installed Codex encoder does not currently transmit the promised 2048-token cap', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['qualification/cli/codex-trial-preflight.mjs'], { timeout: 20000 });
  const r = JSON.parse(stdout);
  assert.equal(r.ready, false); assert.equal(r.interceptedHttpCalls, 1);
  assert.equal(r.officialRequest, true); assert.equal(r.escapedHttpAttempts, 0);
  assert.equal(r.standardTierEncoded, true); assert.equal(r.encodedToolChoice, 'none');
  assert.equal(r.toolsOmitted, true); assert.equal(r.storeDisabled, true);
  assert.equal(r.retryableResponseStatus, 429);
  assert.equal(r.requestedMaxOutputTokens, 2048); assert.equal(r.encodedMaxOutputTokens, null);
  assert.equal(r.liveInferenceCalls, 0); assert.equal(r.trialCallsConsumed, 0);
  assert.ok(r.warnings.includes('output-target-not-a-server-limit'));
  assert.equal(r.limits.outputControl, 'soft-target'); assert.equal(r.limits.provider, 'openai-codex');
  assert.ok(r.reasons.includes('subscription-only-billing-unverified'));
  assert.match(r.adapterSha256, /^[a-f0-9]{64}$/);
});

test('installed Codex encoder/decoder preserves the bounded synthetic workflow across journal reopen, offline', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['test/fixtures/codex-trial-offline.mjs'], { timeout: 20000 });
  const r = JSON.parse(stdout);
  assert.equal(r.interceptedPostCalls, 3); assert.equal(r.mockJournalAttempts, 3);
  assert.equal(r.persistedAcrossReopen, true); assert.equal(r.fourthBlocked, true);
  assert.equal(r.escapedHttpAttempts, 0); assert.equal(r.liveInferenceCalls, 0);
  assert.equal(r.liveTrialCallsConsumed, 0); assert.equal(r.credentialsRead, false);
  assert.equal(r.publicBudgetTouched, false);
});
