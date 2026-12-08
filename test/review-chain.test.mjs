import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewOrder,runReviewChain,modelFamily} from '../src/runtime/main/review-chain.ts';

// Owner 2026-11-20: Claude -> OpenAI -> Gemini -> Claude; OpenAI -> Claude -> Gemini -> OpenAI;
// Gemini -> Claude -> OpenAI -> Gemini; Qwen Main -> Claude -> OpenAI -> Gemini -> (local).
test('review order puts other vendors first, then the drafter vendor, then the local model as the final fallback', () => {
  assert.deepEqual(reviewOrder(new Set(['anthropic'])), ['openai','google','anthropic','local']);
  assert.deepEqual(reviewOrder(new Set(['openai'])), ['anthropic','google','openai','local']);
  assert.deepEqual(reviewOrder(new Set(['google'])), ['anthropic','openai','google','local']);
  assert.deepEqual(reviewOrder(new Set(['local'])), ['anthropic','openai','google','local']);
  // Mixed candidate: Qwen Main staged a Gemini worker result.
  assert.deepEqual(reviewOrder(new Set(['local','google'])), ['anthropic','openai','google','local']);
  assert.throws(() => reviewOrder(new Set()), /review-drafter-family-unknown/);
});

const reviewer = (family, route, outcome, calls) => ({family, route, model: route + '-m', run: async () => {
  calls.push(route);
  if (outcome instanceof Error) throw outcome;
  return {state: outcome, requestId: route + '-1', route, model: route + '-m', ...(outcome === 'unavailable' ? {reason: 'quota-reserve'} : {feedback: ''})};
}});

test('unavailable falls through to the next vendor; first verdict stops the chain', async () => {
  const calls = [];
  const result = await runReviewChain({drafters: new Set(['anthropic']), reviewers: [
    reviewer('anthropic', 'claude-review', 'approved', calls),
    reviewer('openai', 'pi-review', 'unavailable', calls),
    reviewer('google', 'agy-review', 'approved', calls)]});
  assert.deepEqual(calls, ['pi-review', 'agy-review']);
  assert.equal(result.state, 'approved');
  assert.equal(result.route, 'agy-review');
  assert.equal(result.reviewerFamily, 'google');
  assert.equal(result.sameFamily, false);
  assert.deepEqual(result.skipped, [{family: 'openai', route: 'pi-review', model: 'pi-review-m', reason: 'quota-reserve'}]);
});

test('changes-requested is final and does not move to another reviewer', async () => {
  const calls = [];
  const result = await runReviewChain({drafters: new Set(['local']), reviewers: [
    reviewer('anthropic', 'claude-review', 'changes-requested', calls),
    reviewer('openai', 'pi-review', 'approved', calls)]});
  assert.deepEqual(calls, ['claude-review']);
  assert.equal(result.state, 'changes-requested');
});

test('same-vendor review only after every other vendor is unavailable, and is labelled', async () => {
  const calls = [];
  const result = await runReviewChain({drafters: new Set(['openai']), reviewers: [
    reviewer('openai', 'pi-review', 'approved', calls),
    reviewer('anthropic', 'claude-review', new Error('not logged in'), calls),
    reviewer('google', 'agy-review', 'unavailable', calls)]});
  assert.deepEqual(calls, ['claude-review', 'agy-review', 'pi-review']);
  assert.equal(result.state, 'approved');
  assert.equal(result.sameFamily, true);
  assert.equal(result.skipped.length, 2);
  assert.match(result.skipped[0].reason, /not logged in/);
});

test('missing vendors are recorded as not configured; nothing available is unavailable', async () => {
  const calls = [];
  const result = await runReviewChain({drafters: new Set(['google']), reviewers: [reviewer('google', 'agy-review', 'unavailable', calls)]});
  assert.equal(result.state, 'unavailable');
  assert.match(result.reason, /^no-reviewer-available/);
  assert.deepEqual(result.skipped.map(s => s.family + ':' + s.reason), ['anthropic:not-configured', 'openai:not-configured', 'google:quota-reserve', 'local:not-configured']);
});

test('a policy order can admit the local model as a cross-vendor reviewer', async () => {
  assert.deepEqual(reviewOrder(new Set(['anthropic']), ['openai', 'local', 'google']), ['openai', 'local', 'google', 'anthropic']);
});

test('cloud vendors left out of a short policy order still come before a same-vendor review', async () => {
  assert.deepEqual(reviewOrder(new Set(['openai']), ['openai']), ['anthropic', 'google', 'openai', 'local']);
  assert.deepEqual(reviewOrder(new Set(['local']), ['google']), ['google', 'anthropic', 'openai', 'local']);
});

test('an aborted chain stops without trying further reviewers', async () => {
  const calls = [], controller = new AbortController(); controller.abort();
  const result = await runReviewChain({drafters: new Set(['local']), signal: controller.signal, reviewers: [reviewer('anthropic', 'claude-review', 'approved', calls)]});
  assert.equal(result.state, 'unavailable');
  assert.equal(result.reason, 'review-aborted');
  assert.deepEqual(calls, []);
});

test('model family mapping', () => {
  assert.equal(modelFamily('local-openai', 'Qwen3.8-27B'), 'local');
  assert.equal(modelFamily('claude-cli', 'claude-opus-5-5'), 'anthropic');
  assert.equal(modelFamily('openai-codex', 'gpt-6.1-sol'), 'openai');
  assert.equal(modelFamily('agy-cli', 'gemini-4-argon-high'), 'google');
  assert.equal(modelFamily('agy', 'claude-sonnet-5-5'), 'anthropic');
  assert.equal(modelFamily('openrouter', 'x'), undefined);
  assert.equal(modelFamily('openrouter', '~openai'), undefined);
  // Through OpenRouter the three reviewer vendors keep their family; any other vendor is 'other'.
  assert.equal(modelFamily('openrouter', 'anthropic/claude-opus-5.5'), 'anthropic');
  assert.equal(modelFamily('openrouter', '~openai/gpt-latest'), 'openai');
  assert.equal(modelFamily('openrouter', 'google/gemini-4-neon'), 'google');
  assert.equal(modelFamily('openrouter', 'deepseek/deepseek-v4-pro'), 'other');
});

test('a Main on another vendor is reviewed by all three cloud vendors first; "other" is never a reviewer of others', () => {
  assert.deepEqual(reviewOrder(new Set(['other'])), ['anthropic','openai','google','other','local']);
  assert.deepEqual(reviewOrder(new Set(['anthropic'])), ['openai','google','anthropic','local']);
});
