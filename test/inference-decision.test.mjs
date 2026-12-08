import test from 'node:test';
import assert from 'node:assert/strict';
import { configureInference, hasActiveToolLoop, inferenceDemand } from '../src/catalog/inference-decision.mjs';
import { selectRoute } from '../src/catalog/router.mjs';
import { buildChatRequest } from '../src/providers/openrouter-transport.mjs';
const now = Date.now(), date = new Date(now).toISOString();
const requestSettings = { maxOutputTokens: 2048, temperature: 0 };
const candidate = () => ({ id: 'provider/model', modelId: 'model', gateway: 'gateway', upstream: 'provider', available: true,
  supportedParameters: ['reasoning', 'temperature'], reasoningOptions: { efforts: ['low', 'medium', 'high'] }, dataClasses: ['public'],
  contextWindow: 10000, maxOutputTokens: 1000, capabilities: ['tools'],
  quality: { modelId: 'model', taskType: 'general', source: 'model-prior', score: 80, observedAt: date },
  pricing: { kind: 'flat-token', inputMicrosPerMillion: 100, outputMicrosPerMillion: 100, requestFeeMicros: 0, source: 'test', observedAt: date } });
const measurement = (reasoningEffort, score) => ({ modelId: 'model', taskType: 'general', reasoningEffort, score,
  source: 'public-benchmark-fixture', metric: 'test-quality', benchmarkVersion: 'v1', observedAt: date, evaluatedAt: date, requestSettings });
const task = { type: 'general', dataClass: 'public', requiredCapabilities: ['tools'], allowedEndpointIds: ['provider/model', 'cheap/model'],
  inputTokenUpperBound: 100, maxOutputTokens: 100, maxRequestMicros: 1000, minQuality: 0, selectionMode: 'quality-first' };

test('workload changes effort without inventing configuration measurements or mutating the input', () => {
  const c = candidate(), before = structuredClone(c);
  for (const [complexity, expected] of [['simple', 'low'], ['standard', 'medium'], ['hard', 'high']]) {
    const chosen = configureInference([c], { phase: 'main', complexity }, { taskType: 'general', now })[0];
    assert.equal(chosen.inference.reasoningEffort, expected);
    assert.equal(chosen.inferenceDecision.configurationEvidence, null);
    assert.equal(chosen.inferenceDecision.basis, 'workload-heuristic-with-model-prior');
    assert.deepEqual(chosen.quality, c.quality);
  }
  assert.deepEqual(c, before);
});
test('only exact model/task/configuration/version evidence can select a measured effort', () => {
  const c = candidate(); c.configurationEvidence = [measurement('low', 90), measurement('high', 80)];
  assert.equal(configureInference([c], { complexity: 'hard' }, { taskType: 'general', now, requestSettings })[0].inference.reasoningEffort, 'low');
  for (const corrupt of [e => { delete e.benchmarkVersion; }, e => { delete e.reasoningEffort; },
    e => { e.modelId = 'other'; }, e => { e.taskType = 'coding'; }, e => { e.evaluatedAt = '2000-01-01'; },
    e => { e.requestSettings = { ...requestSettings, maxOutputTokens: 64000 }; },
    e => { e.requestSettings = { ...requestSettings, temperature: 1 }; }]) {
    const broken = candidate(); broken.configurationEvidence = [measurement('low', 90)]; corrupt(broken.configurationEvidence[0]);
    const result = configureInference([broken], { complexity: 'hard' }, { taskType: 'general', now, requestSettings })[0];
    assert.equal(result.inference.reasoningEffort, 'high'); assert.equal(result.inferenceDecision.configurationEvidence, null);
  }
});
test('incomparable benchmark cohorts remain unknown rather than blending scores', () => {
  const c = candidate(); c.configurationEvidence = [measurement('low', 90), { ...measurement('high', 80), benchmarkVersion: 'v2' }];
  const result = configureInference([c], { complexity: 'standard' }, { taskType: 'general', now, requestSettings })[0];
  assert.equal(result.inference.reasoningEffort, 'medium'); assert.equal(result.inferenceDecision.configurationEvidence, null);
});
test('unknown request defaults and conflicting measurements cannot masquerade as exact configuration evidence', () => {
  const c = candidate(); c.configurationEvidence = [measurement('low', 90)];
  assert.equal(configureInference([c], { complexity: 'hard' }, { taskType: 'general', now })[0].inferenceDecision.configurationEvidence, null);
  c.configurationEvidence.push(measurement('low', 10));
  assert.equal(configureInference([c], { complexity: 'hard' }, { taskType: 'general', now, requestSettings })[0].inferenceDecision.configurationEvidence, null);
  const first = configureInference([c], {}, { requestSettings })[0];
  const second = configureInference([c], {}, { requestSettings: { ...requestSettings, maxOutputTokens: 1024 } })[0];
  assert.notEqual(first.inferenceKey, second.inferenceKey, 'outcomes must not inherit a different token/temperature setting');
});
test('a known explicit temperature is validated and actually sent, rather than only recorded in evidence', () => {
  const c = { ...candidate(), gateway: 'openrouter', modelId: 'test/model', requestModelId: 'test/model', upstreamName: 'Test',
    supportedParameters: ['reasoning', 'temperature', 'tools', 'max_tokens'] };
  const configured = configureInference([c], {}, { requestSettings })[0];
  const request = buildChatRequest(configured, { ...task, maxOutputTokens: 2048, reserveFullInputCapacity: true }, { messages: [], tools: [] });
  assert.equal(request.temperature, 0); assert.equal(request.reasoning.effort, 'medium');
  configured.supportedParameters = configured.supportedParameters.filter(p => p !== 'temperature');
  assert.throws(() => buildChatRequest(configured, { ...task, maxOutputTokens: 2048, reserveFullInputCapacity: true }, { messages: [], tools: [] }), /unsupported-temperature-policy/);
});
test('mandatory reasoning and absent parameter support are respected', () => {
  const c = candidate(); c.reasoningOptions = { mandatory: true, efforts: ['none', 'high'] };
  assert.equal(configureInference([c], { complexity: 'simple' })[0].inference.reasoningEffort, 'high');
  c.supportedParameters = [];
  assert.equal(configureInference([c])[0].inference, undefined);
  assert.throws(() => inferenceDemand({ complexity: 'approve-all' }), /invalid-inference-demand/);
});
test('active tool loops retain endpoint and configuration, not just a model name', () => {
  assert.equal(hasActiveToolLoop({ messages: [{ role: 'toolResult' }] }), true);
  assert.equal(hasActiveToolLoop({ messages: [{ role: 'user', content: 'new phase' }] }), false);
  const c = candidate(), previous = { endpointId: c.id, reasoningEffort: 'low' };
  const locked = configureInference([c], { complexity: 'hard' }, { previous, locked: true })[0];
  assert.equal(locked.inference.reasoningEffort, 'low'); assert.equal(locked.inferenceDecision.locked, true);
  c.reasoningOptions.efforts = ['high'];
  assert.equal(configureInference([c], {}, { previous, locked: true })[0].available, false);
});
test('host output cap can select a complete measured configuration and actually sets its temperature', () => {
  const c = candidate(); c.configurationEvidence = [measurement('low', 90), measurement('high', 80)];
  const result = configureInference([c], { complexity: 'hard' }, { taskType: 'general', now,
    requestSettings: { maxOutputTokens: 2048 } })[0];
  assert.deepEqual(result.inference, { reasoningEffort: 'low', temperature: 0 });
  assert.equal(result.inferenceDecision.basis, 'configuration-measurement');
  assert.equal(result.inferenceDecision.requestSettings.maxOutputTokens, 2048);
  c.configurationEvidence = [measurement('low', 80), { ...measurement('low', 90), requestSettings: { maxOutputTokens: 2048, temperature: 1 } }];
  assert.equal(configureInference([c], {}, { taskType: 'general', now, requestSettings: { maxOutputTokens: 2048 } })[0].inference.temperature, 1);
  c.supportedParameters = ['reasoning'];
  assert.equal(configureInference([c], {}, { taskType: 'general', now, requestSettings: { maxOutputTokens: 2048 } })[0].inferenceDecision.configurationEvidence, null);
});
test('locked request settings survive evidence updates and deny incompatible output caps or lost support', () => {
  const c = candidate(); c.configurationEvidence = [measurement('low', 90)];
  const first = configureInference([c], {}, { taskType: 'general', now, requestSettings })[0];
  const previous = { endpointId: c.id, reasoningEffort: first.inference.reasoningEffort,
    requestSettings: first.inferenceDecision.requestSettings, inferenceKey: first.inferenceKey };
  c.configurationEvidence = [{ ...measurement('high', 95), requestSettings: { ...requestSettings, temperature: 1 } }];
  const select = settings => configureInference([c], { complexity: 'hard' }, { taskType: 'general', now,
    previous, locked: true, requestSettings: settings })[0];
  assert.deepEqual(select({ maxOutputTokens: 2048 }).inference, first.inference);
  assert.equal(select({ maxOutputTokens: 1024 }).available, false);
  c.supportedParameters = ['reasoning'];
  assert.equal(select({ maxOutputTokens: 2048 }).available, false);
  assert.throws(() => configureInference([c], {}, { requestSettings: { temperature: NaN } }), /invalid-inference-settings/);
});
test('production quality-first selection does not silently choose cheap lower-quality work', () => {
  const c = candidate(), cheap = { ...candidate(), id: 'cheap/model', quality: { ...c.quality, score: 70 },
    pricing: { ...c.pricing, inputMicrosPerMillion: 1, outputMicrosPerMillion: 1 } };
  const candidates = configureInference([c, cheap], {}, { taskType: 'general', now });
  const result = selectRoute({ task, candidates, availableMicros: 10000, now });
  assert.equal(result.selected.endpointId, c.id); assert.equal(result.policyVersion, 'model-prior-first-config-evidence/v3');
  assert.equal(result.selected.inferenceDecision.configurationEvidence, null);
  const denied = selectRoute({ task: { ...task, lockedEndpointId: c.id }, candidates: [{ ...c, available: false }, cheap], availableMicros: 10000, now });
  assert.equal(denied.selected, null);
});
