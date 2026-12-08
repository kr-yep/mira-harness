import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectOpenRouterReadiness } from '../src/runtime/delegation/openrouter-readiness.mjs';
import { openRouterRequest } from '../src/providers/openrouter-http.mjs';
import { runOpenRouterStatusCommand } from '../scripts/openrouter-status.mjs';

const secret = 'SECRET-DO-NOT-PRINT';
const keyData = { limit: 50, limit_remaining: 50, limit_reset: 'monthly',
  is_management_key: false, usage: 0, label: secret, hash: secret };
const json = data => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } });
function dependencies({ key = keyData, credits = { total_credits: 80, total_usage: 15 }, creditsError } = {}) {
  const calls = [];
  return { calls, credentialReader: async () => secret, offline: false,
    fetchImpl: async (url, request) => {
      calls.push({ url, method: request.method, redirect: request.redirect });
      assert.equal(request.headers.Authorization, `Bearer ${secret}`);
      if (url.endsWith('/key')) return json(key);
      if (creditsError) throw new Error(secret);
      return json(credits);
    } };
}

test('status separates lifetime balance, monthly key cap, account monthly opening and BYOK', async () => {
  const deps = dependencies();
  const report = await inspectOpenRouterReadiness(deps);
  assert.equal(report.authenticated, true);
  assert.equal(report.key.keyRemainingUsd, 50);
  assert.equal(report.key.keyReset, 'monthly');
  assert.deepEqual(report.accountCredits, { status: 'verified', balanceVerified: true,
    totalCreditsUsd: 80, lifetimeUsageUsd: 15, balanceUsd: 65 });
  assert.equal(report.accountMonthlyOpening.currentMonthSpendUsd, null);
  assert.equal(report.byok.status, 'unverified');
  assert.equal(report.creditsOnly.status, 'unverified');
  assert.equal(report.workerReady, false);
  assert.equal(report.routes.free.creditsOnlyRequired,false);
  assert.equal(report.routes.paid.creditsOnlyRequired,true);
  assert.ok(!report.routes.free.blockers.includes('byok-and-credits-only-unverified'));
  assert.ok(report.routes.paid.blockers.includes('byok-and-credits-only-unverified'));
  assert.ok(report.blockers.includes('account-monthly-opening-unverified'));
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.deepEqual(deps.calls, ['/key', '/credits'].map(path => ({
    url: `https://openrouter.ai/api/v1${path}`, method: 'GET', redirect: 'error' })));
});

test('denied credits keeps verified key and never echoes response body', async () => {
  const deps = dependencies();
  const originalFetch = deps.fetchImpl;
  deps.fetchImpl = async (url, req) => url.endsWith('/credits') ? new Response(secret, { status: 403 }) : originalFetch(url, req);
  const report = await inspectOpenRouterReadiness(deps);
  assert.equal(report.key.status, 'verified');
  assert.equal(report.authenticated, true);
  assert.equal(report.accountCredits.balanceVerified, false);
  assert.ok(report.blockers.includes('account-credits-unavailable-or-invalid'));
  assert.equal(JSON.stringify(report).includes(secret), false);
});

test('malformed or mismatched credits fields fail closed', async () => {
  for (const credits of [null, {}, { total_credits: '80', total_usage: 15 },
    { total_credits: 80, usage: 15 }, { total_credits: 80, total_usage: -1 },
    { total_credits: Infinity, total_usage: 0 }, { total_credits: 80, total_usage: null }]) {
    const report = await inspectOpenRouterReadiness(dependencies({ credits }));
    assert.equal(report.accountCredits.balanceVerified, false);
    assert.equal(report.key.status, 'verified');
    assert.equal(report.workerReady, false);
  }
});

test('zero or negative credits and exhausted key block activation without opening at zero', async () => {
  for (const total_usage of [80, 90]) {
    const report = await inspectOpenRouterReadiness(dependencies({
      key: { ...keyData, limit_remaining: 0 }, credits: { total_credits: 80, total_usage } }));
    assert.equal(report.accountCredits.balanceVerified, true);
    assert.ok(report.blockers.includes('account-credits-exhausted'));
    assert.ok(report.blockers.includes('key-allowance-exhausted'));
    assert.equal(report.accountMonthlyOpening.currentMonthSpendUsd, null);
    assert.equal(report.workerReady, false);
  }
});

test('inconsistent key allowance fails verification while account credit evidence survives', async () => {
  const report = await inspectOpenRouterReadiness(dependencies({ key: { ...keyData, limit_remaining: 51 } }));
  assert.equal(report.key.status, 'unknown');
  assert.equal(report.authenticated, false);
  assert.equal(report.accountCredits.balanceVerified, true);
});

test('nonmonthly or unlimited key allowance does not assert monthly cap', async () => {
  for (const key of [{ ...keyData, limit_reset: 'daily' }, { ...keyData, limit: null, limit_remaining: null }]) {
    const report = await inspectOpenRouterReadiness(dependencies({ key }));
    assert.ok(report.blockers.includes('monthly-key-cap-unverified'));
    assert.equal(report.workerReady, false);
  }
});

test('credential and network exceptions cannot leak secrets', async () => {
  let fetched = false;
  const missing = await inspectOpenRouterReadiness({ credentialReader: async () => { throw new Error(secret); },
    fetchImpl: async () => { fetched = true; } });
  assert.equal(fetched, false);
  assert.deepEqual(missing.blockers, ['pi-openrouter-credential-unavailable']);
  const network = await inspectOpenRouterReadiness(dependencies({ creditsError: true }));
  assert.equal(network.key.status, 'verified');
  assert.equal(JSON.stringify([missing, network]).includes(secret), false);
});

test('credits allowlist permits GET only, forbids arbitrary paths and management endpoints', async () => {
  let fetched = false;
  const options = { apiKey: secret, offline: false, fetchImpl: async () => { fetched = true; return json({}); } };
  for (const path of ['/credits?foo=bar', '/byok', '/activity', 'https://evil.test/credits']) {
    await assert.rejects(openRouterRequest(path, options), /request-not-allowed/);
  }
  await assert.rejects(openRouterRequest('/credits', { ...options, body: {} }), /request-not-allowed/);
  assert.equal(fetched, false);
});

test('CLI accepts only explicit Pi path; tests use injected credentials/network', async () => {
  for (const args of [[], ['--config', 'host.json'], ['--pi-cli', ''], ['--pi-cli', 'pi.js', '--enable']]) {
    await assert.rejects(runOpenRouterStatusCommand(args), /Usage: --pi-cli PATH/);
  }
  let observedPath;
  const deps = dependencies();
  const report = await runOpenRouterStatusCommand(['--pi-cli', 'pi.js'], {
    ...deps, credentialReader: async path => { observedPath = path; return secret; } });
  assert.ok(observedPath.endsWith('pi.js'));
  assert.equal(report.key.status, 'verified');
  assert.equal(report.workerReady, false);
});
