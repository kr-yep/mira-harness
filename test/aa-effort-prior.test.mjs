import test from 'node:test';
import assert from 'node:assert/strict';
import snapshot from '../data/aa-gpt6-efforts.json' with { type: 'json' };
import { AA_EFFORT_URL, parseAaEffortObservation } from '../src/catalog/aa-effort-prior.mjs';
import { configureInference } from '../src/catalog/inference-decision.mjs';
import { fetchMetadata } from '../src/catalog/metadata.mjs';

const now = Date.parse(snapshot.observedAt);
const candidate = observation => ({ id: 'official-document', modelId: 'gpt-6-astra', available: true,
  supportedParameters: ['reasoning'], reasoningOptions: { efforts: ['low', 'medium', 'high', 'xhigh'] }, aaEffortObservation: observation });
const configure = (observation = snapshot, demand = { phase: 'main' }, options = {}) =>
  configureInference([candidate(observation)], demand, { taskType: 'document', now, requestSettings: { maxOutputTokens: null }, ...options })[0];
const row = (effort, score) => ({ release: { slug: 'gpt-6-astra' }, creator: { slug: 'openai' },
  isReasoning: true, effort: { slug: effort }, intelligenceIndex: score, intelligenceIndexIsEstimated: false });
const page = rows => {
  const flight = `1:${JSON.stringify({ models: rows })}\n`;
  const split = Math.floor(flight.length / 2);
  return 'Artificial Analysis Intelligence Index v4.3' + [flight.slice(0, split), flight.slice(split)]
    .map(part => `<script>self.__next_f.push(${JSON.stringify([1, part])})</script>`).join('');
};

test('parse bounded JSON-only flight data, not scripts, claims or model permissions', () => {
  const html = page([row('low', 20), row('high', 30)]) + '<script>globalThis.AA_EXECUTED = true</script>';
  const observation = parseAaEffortObservation(html, { observedAt: snapshot.observedAt });
  assert.equal(globalThis.AA_EXECUTED, undefined);
  assert.deepEqual(observation.variants.map(r => [r.reasoningEffort, r.score]), [['low', 20], ['high', 30]]);
  assert.equal(observation.evaluatedAt, null);
  assert.deepEqual(observation.requestSettings, { maxOutputTokens: null, temperature: null });
  assert.match(observation.sourceHash, /^[a-f0-9]{64}$/);
  assert.equal(observation.source, AA_EFFORT_URL);
});

test('unknown schema, estimated scores, conflicting variants/version and oversized input fail closed', () => {
  for (const html of ['not model data', page([row('low', 20)]),
    page([row('low', 20), row('low', 21), row('high', 30)]),
    page([row('low', 20), { ...row('high', 30), intelligenceIndexIsEstimated: true }]),
    page([row('low', 20), { ...row('high', 30), creator: { slug: 'unknown' } }]),
    page([row('low', 20), { ...row('high', 30), isReasoning: false }]),
    page([row('low', 20), row('high', 30)]) + 'Intelligence Index v9.9', 'x'.repeat(8 * 1024 * 1024 + 1)]) {
    assert.throws(() => parseAaEffortObservation(html), /aa-/);
  }
});

test('real published snapshot, as of capture: effort-specific priors, never configuration measurements', () => {
  for (const [demand, effort, score] of [
    [{ phase: 'main' }, 'high', 51.0480721636152],
    [{ phase: 'worker', complexity: 'simple' }, 'low', 45.9944993120341],
    [{ phase: 'worker' }, 'medium', 49.6685363034369],
    [{ phase: 'review' }, 'xhigh', 52.5059027108782],
    [{ phase: 'main', complexity: 'hard' }, 'xhigh', 52.5059027108782],
  ]) {
    const result = configure(snapshot, demand), decision = result.inferenceDecision;
    assert.equal(result.inference.reasoningEffort, effort);
    assert.equal(decision.basis, 'workload-heuristic-with-effort-prior');
    assert.equal(decision.effortPrior.score, score);
    assert.equal(decision.configurationEvidence, null);
    assert.equal(decision.modelPrior, null);
    assert.ok(decision.unknowns.includes('effort-prior-transfer-unverified'));
    assert.equal(decision.effortPrior.sourceRequestSettings.maxOutputTokens, null);
  }
});

test('ranking really uses the observations, not a fixed effort ordering or price threshold', () => {
  const synthetic = structuredClone(snapshot);
  synthetic.variants.find(v => v.reasoningEffort === 'low').score = 99;
  assert.equal(configure(synthetic).inference.reasoningEffort, 'low');
  assert.equal(configure(synthetic).inferenceDecision.effortPrior.score, 99);
});

test('missing peers, duplicates, stale/future capture, different model/cohort fail to heuristic, not score borrowing', () => {
  const changes = [o => { o.variants = o.variants.filter(v => v.reasoningEffort === 'high'); },
    o => o.variants.push(o.variants[0]), o => { o.observedAt = new Date(now - 91 * 86400000).toISOString(); },
    o => { o.observedAt = new Date(now + 1).toISOString(); }, o => { o.modelId = 'another-model'; },
    o => { o.metric = 'different-index'; }, o => { o.source = 'https://example.org'; }];
  for (const change of changes) {
    const o = structuredClone(snapshot); change(o);
    const result = configure(o);
    assert.equal(result.inference.reasoningEffort, 'medium');
    assert.equal(result.inferenceDecision.effortPrior, null);
    assert.equal(result.inferenceDecision.basis, 'workload-heuristic-with-model-prior');
  }
});

test('active lane preserves actually sent effort and does not attach another effort score', () => {
  const previous = { endpointId: 'official-document', reasoningEffort: 'low',
    inferenceKey: 'reasoning-low/v1/out-unknown/temp-default-unknown', requestSettings: { maxOutputTokens: null, temperature: null } };
  const result = configure(snapshot, { phase: 'main', complexity: 'hard' }, { previous, locked: true });
  assert.equal(result.inference.reasoningEffort, 'low');
  assert.equal(result.inferenceDecision.effortPrior.mode, 'retained-configuration-reference');
  assert.match(result.warnings.at(-1), /retained configuration/);
  assert.equal(result.inferenceDecision.effortPrior.score, 45.9944993120341);
  assert.deepEqual(result.inferenceDecision.effortPrior.compared, [{ reasoningEffort: 'low', score: 45.9944993120341 }]);
});

test('AA refresh uses the existing bounded, credential-free metadata GET, never inference', async () => {
  let calls = 0;
  const html = page([row('low', 20), row('high', 30)]);
  const fetchImpl = async (url, options) => {
    calls++;
    assert.equal(url, AA_EFFORT_URL); assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
    assert.deepEqual(options.headers, { Accept: 'text/html' });
    return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  assert.equal(await fetchMetadata(AA_EFFORT_URL, { fetchImpl, offline: false }), html);
  await assert.rejects(fetchMetadata(`${AA_EFFORT_URL}?private-input=secret`, { fetchImpl, offline: false }), /url-not-allowed/);
  await assert.rejects(fetchMetadata(AA_EFFORT_URL, { fetchImpl, offline: true }), /offline/);
  await assert.rejects(fetchMetadata(AA_EFFORT_URL, { fetchImpl, offline: false, maxBytes: 10 }), /body-too-large/);
  assert.equal(calls, 2);
});
