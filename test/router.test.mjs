import test from 'node:test';
import assert from 'node:assert/strict';
import { selectRoute } from '../src/catalog/router.mjs';
import { tokenCost, sumAmounts } from '../src/usage/money.mjs';
import { fixtureTask, fixtureCandidates, fixtureNow } from '../examples/fixtures.mjs';

function input() {
  return {
    task: structuredClone(fixtureTask), candidates: structuredClone(fixtureCandidates),
    availableMicros: 100_000, now: fixtureNow, allowSynthetic: true,
  };
}

test('automatically selects least bounded cost above quality floor, not highest score', () => {
  const result = selectRoute(input());
  assert.equal(result.selected.endpointId, fixtureCandidates[0].id);
  assert.equal(result.selected.reservedMicros, 4400);
  assert.equal(result.selected.synthetic, true);
});

test('higher task quality floor selects stronger candidate without manual switching', () => {
  const args = input();
  args.task.minQuality = 85;
  assert.equal(selectRoute(args).selected.endpointId, fixtureCandidates[1].id);
});

test('private data is not eligible on public-only endpoints', () => {
  const args = input();
  args.task.dataClass = 'private';
  const result = selectRoute(args);
  assert.equal(result.selected, null);
  assert.ok(result.decisions.every((d) => d.reason === 'privacy-policy'));
});

test('catalog claims cannot activate private routing, even with official-looking model names', () => {
  for (const gateway of ['openrouter', 'gmi', 'openai', 'google']) {
    const args = input(); args.task.dataClass = 'private';
    for (const c of args.candidates) Object.assign(c, { gateway, upstream: 'openai',
      dataClasses: ['public', 'private'], baseUrl: 'https://api.openai.com/v1' });
    const result = selectRoute(args);
    assert.equal(result.selected, null);
    assert.ok(result.decisions.every(d => d.reason === 'privacy-policy'));
  }
});

test('a free but unapproved downstream is rejected', () => {
  const args = input();
  args.task.allowedEndpointIds = [fixtureCandidates[1].id];
  Object.assign(args.candidates[0].pricing, { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0 });
  assert.equal(selectRoute(args).selected.endpointId, fixtureCandidates[1].id);
});

test('unknown or malformed prices never become zero-cost routes', () => {
  for (const price of [null, { kind: 'flat-token' }, { ...fixtureCandidates[0].pricing, inputMicrosPerMillion: -1 }]) {
    const args = input();
    args.candidates = [args.candidates[0]];
    args.candidates[0].pricing = price;
    assert.equal(selectRoute(args).selected, null);
  }
});

test('stale or future prices are rejected', () => {
  for (const date of ['2025-01-01', '2026-02-01']) {
    const args = input();
    args.candidates.forEach((c) => { c.pricing.observedAt = date; });
    assert.equal(selectRoute(args).selected, null);
  }
});

test('benchmark version mismatch does not inherit original score', () => {
  const args = input();
  args.candidates[0].modelId = 'unmeasured-finetune';
  assert.equal(selectRoute(args).selected.endpointId, fixtureCandidates[1].id);
});

test('synthetic fixtures require explicit opt-in', () => {
  const args = input();
  delete args.allowSynthetic;
  assert.equal(selectRoute(args).selected, null);
});

test('insufficient monthly or per-request budget stops selection', () => {
  const args = input();
  args.availableMicros = 100;
  assert.equal(selectRoute(args).selected, null);
  args.availableMicros = 100_000;
  args.task.maxRequestMicros = 100;
  assert.equal(selectRoute(args).selected, null);
});

test('requires verified capability bounds and availability, including output tokens', () => {
  for (const change of [
    { capabilities: [] }, { contextWindow: 100 }, { maxOutputTokens: 100 }, { available: false },
    { maxInputTokens: 100 },
  ]) {
    const args = input();
    args.candidates.forEach((c) => Object.assign(c, change));
    assert.equal(selectRoute(args).selected, null);
  }
});

test('duplicate endpoint identities are not accepted', () => {
  const args = input();
  args.candidates.push(structuredClone(args.candidates[0]));
  assert.throws(() => selectRoute(args), /duplicate/);
});

test('integer money rounds up and rejects unsafe arithmetic', () => {
  assert.equal(tokenCost(1, 1), 1);
  assert.equal(tokenCost(2000, 1_000_000), 2000);
  assert.throws(() => tokenCost(-1, 1));
  assert.throws(() => tokenCost(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), /overflow/);
  assert.throws(() => sumAmounts(Number.MAX_SAFE_INTEGER, 1), /overflow/);
});
