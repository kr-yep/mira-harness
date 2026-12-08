import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeExistingCodexCredential, summarizeCodexUsage, readCodexSubscriptionStatus } from '../src/usage/codex-subscription-status.mjs';
const now = 1000000;
const token = `fake.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test-account' } })).toString('base64url')}.fake`;
const auth = a => JSON.stringify({ 'openai-codex': { type: 'oauth', access: token, expires: now + 120000, ...a } });
const options = { agentDir: '/test', now: () => now, readAuth: async p => { assert.match(p, /auth.json$/); return auth(); } };
const response = p => new Response(JSON.stringify(p), { headers: { 'content-type': 'application/json' } });

test('only an existing, nonexpiring Codex OAuth credential is considered', () => {
  assert.equal(decodeExistingCodexCredential(auth(), now).accountId, 'test-account');
  for (const a of [{ type: 'api_key' }, { expires: now }, { expires: 'later' }, { access: 'SECRET-CANARY' }, { accountId: 'another-account' }])
    assert.throws(() => decodeExistingCodexCredential(auth(a), now), /existing-codex-oauth-unavailable-or-expiring/);
});
test('passive GET is pinned, does not follow redirects, and reveals only allowlisted metadata', async () => {
  let calls = 0;
  const r = await readCodexSubscriptionStatus({ ...options, fetchImpl: async (url, o) => {
    calls++;
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage'); assert.equal(o.method, 'GET');
    assert.equal(o.redirect, 'error'); assert.equal(o.headers['x-openai-codex-luna-reserve'], undefined);
    assert.equal(o.headers.Authorization, `Bearer ${token}`);
    return response({ account_id: 'test-account', email: 'PRIVATE-CANARY', plan_type: 'pro',
      rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 2 } },
      credits: { has_credits: false, unlimited: false, balance: '0.00' } });
  } });
  assert.equal(calls, 1); assert.equal(r.available, true); assert.equal(r.observation.ordinaryUsageAllowed, true);
  assert.equal(r.observation.creditBalanceIsZero, true); assert.equal(r.observation.accountMatches, true);
  assert.equal(r.readyForTrial, false, 'an observation command is not execution admission');
  assert.equal(r.reason, 'observation-only-no-execution-admission');
  assert.equal(r.inferenceCalls, 0); assert.equal(r.credentialsModified, false);
  for (const text of [token, 'PRIVATE-CANARY', 'test-account']) assert.ok(!JSON.stringify(r).includes(text));
});
test('missing or malformed quota/credit fields stay unknown, never free or available', () => {
  const r = summarizeCodexUsage({ plan_type: 'SECRET-CANARY', rate_limit: { allowed: 'yes', primary_window: { used_percent: -1 } },
    credits: { has_credits: 'false', balance: '' } }, 'test-account');
  assert.equal(r.plan, 'unknown'); assert.equal(r.ordinaryUsageAllowed, null);
  assert.equal(r.primaryUsedPercent, null); assert.equal(r.hasCredits, null); assert.equal(r.creditBalanceIsZero, null);
  assert.equal(r.subscriptionOnlyEnforced, false);
});
test('documented ProLite and usage-based plans remain distinct; credit presence is not billing permission', () => {
  for (const plan of ['prolite', 'self_serve_business_usage_based', 'enterprise_cbp_usage_based']) {
    const r = summarizeCodexUsage({ plan_type: plan, credits: { balance: '12.50' }, spend_control: { reached: true } });
    assert.equal(r.plan, plan); assert.equal(r.creditBalanceIsZero, false);
    assert.equal(r.spendControlReached, true); assert.equal(r.subscriptionOnlyEnforced, false);
  }
});

test('HTTP failures, redirects, oversized bodies and exceptions do not leak raw data or retry', async () => {
  for (const fn of [() => new Response('SECRET-CANARY', { status: 401 }),
    () => new Response('SECRET-CANARY', { status: 302, headers: { location: 'https://evil.invalid' } }),
    () => response({ large: 'X'.repeat(70000) }), () => { throw new Error(token); }]) {
    let calls = 0;
    const r = await readCodexSubscriptionStatus({ ...options, fetchImpl: async () => { calls++; return fn(); } });
    assert.equal(r.available, false); assert.equal(calls, 1);
    assert.ok(!JSON.stringify(r).includes('SECRET-CANARY')); assert.ok(!JSON.stringify(r).includes(token));
  }
});
test('unavailable/expired auth or cancellation prevents any authenticated request', async () => {
  for (const extra of [{ readAuth: async () => auth({ expires: now }) }, { readAuth: async () => { throw new Error(token); } },
    { signal: AbortSignal.abort() }]) {
    const r = await readCodexSubscriptionStatus({ ...options, ...extra, fetchImpl: async () => { assert.fail('no request permitted'); } });
    assert.equal(r.authenticatedGetAttempts, 0); assert.equal(r.readyForTrial, false);
  }
});
