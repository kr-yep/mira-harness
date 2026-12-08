import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexTrialJournal, observeIncludedHeadroom, runCodexSyntheticTurn } from '../qualification/lib/codex-subscription-trial.mjs';

const credential = { access: 'synthetic-test-token', accountId: 'synthetic-account' };
function observation() { return { available: true, observedAt: new Date().toISOString(), observation: {
  plan: 'prolite', accountMatches: true, ordinaryUsageAllowed: true, limitReached: false,
  primaryUsedPercent: 5, secondaryUsedPercent: 10, creditsPresent: true, hasCredits: false,
  unlimitedCredits: false, creditBalanceIsZero: true, spendControlReached: false,
} }; }
function fixture(t, overrides = {}) {
  const journal = new CodexTrialJournal(':memory:'); t.after(() => journal.close()); let postCalls = 0;
  return { journal, credential, observe: async () => observation(), admitSubscriptionOnly: async () => true,
    post: async (url, options) => {
      postCalls++; assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
      assert.equal(options.redirect, 'error'); assert.equal(options.method, 'POST');
      return new Response('synthetic-local-response');
    }, calls: () => postCalls, ...overrides };
}
function sender({ fail = false, twice = false, mutate = x => x, text = '合成草稿：6人；日期與場地待確認，費用未知，未寄送。' } = {}) {
  return async function* (model, context, options) {
    assert.equal(options.maxRetries, 0); assert.equal(options.serviceTier, 'default');
    assert.equal(options.transport, 'sse'); assert.equal(context.messages.length, 1);
    const body = mutate({ model: model.id, store: false, stream: true, service_tier: 'default',
      instructions: context.systemPrompt, tool_choice: 'none',
      input: [{ role: 'user', content: [{ type: 'input_text', text: context.messages[0].content }] }] });
    const encoded = { method: 'POST', body: JSON.stringify(body), headers: {
      Authorization: `Bearer ${credential.access}`, 'ChatGPT-Account-Id': credential.accountId,
    } };
    const result = await options.fetch('https://chatgpt.com/backend-api/codex/responses', encoded);
    await result.text();
    if (twice) await options.fetch('https://chatgpt.com/backend-api/codex/responses', encoded);
    if (fail) { yield { type: 'error', error: { errorMessage: 'SECRET ERROR BODY' } }; return; }
    yield { type: 'done', reason: 'stop', message: { content: [
      { type: 'thinking', thinking: 'Never store this synthetic reasoning block' }, { type: 'text', text },
    ] } };
  };
}

test('fresh headroom is observation, never sufficient subscription-only execution admission', async t => {
  const s = fixture(t, { admitSubscriptionOnly: undefined, send: sender(), observe: () => assert.fail('unnecessary account query') });
  assert.equal(observeIncludedHeadroom(observation()), true);
  const denied = await runCodexSyntheticTurn(s);
  assert.equal(denied.postAttempts, 0); assert.equal(denied.reason, 'subscription-only-admission-unavailable');
  assert.equal(s.calls(), 0); assert.equal(s.journal.entries().length, 0);
});
test('unknown, exhausted, paid-credit, mismatched and stale observations reject', () => {
  for (const patch of [{ plan: 'business' }, { accountMatches: null }, { primaryUsedPercent: 80 },
    { secondaryUsedPercent: 99 }, { ordinaryUsageAllowed: false }, { limitReached: true },
    { hasCredits: true }, { unlimitedCredits: true }, { creditBalanceIsZero: null }, { spendControlReached: null }]) {
    const s = observation(); Object.assign(s.observation, patch); assert.equal(observeIncludedHeadroom(s), false);
  }
  const s = observation(); s.observedAt = new Date(Date.now() - 10000).toISOString();
  assert.equal(observeIncludedHeadroom(s), false);
});
test('three fixed synthetic stages persist original/correction/draft; fourth cannot send or create an allowance', async t => {
  const s = fixture(t, { send: sender() });
  for (let i = 1; i <= 3; i++) {
    const result = await runCodexSyntheticTurn(s);
    assert.equal(result.kind, 'synthetic-draft-received'); assert.equal(result.sequence, i);
    assert.equal(result.monetaryReceiptAvailable, false); assert.equal(result.publicBudgetTouched, false);
  }
  const rows = s.journal.entries();
  assert.match(rows[0].prompt, /8人/); assert.match(rows[1].prompt, /更正：人數改為6人/);
  assert.match(rows[2].prompt, /短筆記/); assert.match(rows[2].prompt, /後續更正/);
  assert.ok(!JSON.stringify(rows).includes('synthetic reasoning'));
  assert.equal((await runCodexSyntheticTurn(s)).postAttempts, 0); assert.equal(s.calls(), 3);
  assert.equal(s.journal.entries().length, 3);
});
test('failure after POST keeps the attempt unresolved; no automatic retry or raw errors', async t => {
  const s = fixture(t, { send: sender({ fail: true }) });
  const r = await runCodexSyntheticTurn(s); assert.equal(r.postAttempts, 1);
  assert.ok(!JSON.stringify(r).includes('SECRET')); assert.equal(s.journal.entries()[0].state, 'unknown');
  assert.equal((await runCodexSyntheticTurn(s)).postAttempts, 0); assert.equal(s.calls(), 1);
});
test('unexpected tier, extra tools, different input or cache identity cannot reach transport', async t => {
  for (const mutate of [p => ({ ...p, service_tier: 'priority' }), p => ({ ...p, tools: [] }),
    p => ({ ...p, input: [] }), p => ({ ...p, prompt_cache_key: 'current-private-session' }),
    p => ({ ...p, extra: 'private context' }), p => ({ ...p, text: { verbosity: 'private context' } }),
    p => ({ ...p, input: [{ ...p.input[0], extra: 'private context' }] })]) {
    const s = fixture(t, { send: sender({ mutate }) });
    assert.equal((await runCodexSyntheticTurn(s)).postAttempts, 0);
    assert.equal(s.calls(), 0); assert.equal(s.journal.entries().length, 0);
  }
});
test('a retrying adapter can never issue a second POST', async t => {
  const s = fixture(t, { send: sender({ twice: true }) });
  assert.equal((await runCodexSyntheticTurn(s)).postAttempts, 1);
  assert.equal(s.calls(), 1); assert.equal(s.journal.entries()[0].state, 'unknown');
});
test('oversized or credential-echoing output is not stored as a completed draft', async t => {
  let oversizedPosts = 0;
  const s = fixture(t, { send: sender(), post: async () => { oversizedPosts++; return new Response('x'.repeat(262145)); } });
  assert.equal((await runCodexSyntheticTurn(s)).kind, 'subscription-trial-stopped');
  assert.equal(oversizedPosts, 1); assert.equal(s.journal.entries()[0].state, 'unknown');
  const secret = fixture(t, { send: sender({ text: credential.access }) });
  assert.equal((await runCodexSyntheticTurn(secret)).kind, 'subscription-trial-stopped');
  assert.equal(secret.calls(), 1); assert.ok(!JSON.stringify(secret.journal.entries()).includes(credential.access));
});
test('cancellation interrupts a stuck observation without sending or consuming a trial slot', async t => {
  const controller = new AbortController(); let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const s = fixture(t, { send: sender(), signal: controller.signal, observe: () => { entered(); return new Promise(() => {}); } });
  const pending = runCodexSyntheticTurn(s); await started; controller.abort();
  const r = await pending; assert.equal(r.reason, 'subscription-trial-interrupted');
  assert.equal(r.postAttempts, 0); assert.equal(s.calls(), 0); assert.equal(s.journal.entries().length, 0);
});

test('reopen and competing connections cannot reset a pending attempt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-codex-trial-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'trial.sqlite'); let a = new CodexTrialJournal(path), b = new CodexTrialJournal(path);
  try {
    const p = a.prompt(); assert.equal(a.reserve(p), 1);
    assert.throws(() => b.reserve(p), /subscription-trial-unresolved/);
  } finally { a.close(); b.close(); }
  a = new CodexTrialJournal(path);
  try { assert.equal(a.entries().length, 1); assert.throws(() => a.next(), /subscription-trial-unresolved/); }
  finally { a.close(); }
});
