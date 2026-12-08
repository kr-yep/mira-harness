import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decimalCeil, priceUpperBound, normalizeModels, normalizeEndpoints, refreshCatalog, shortlist } from '../src/catalog/catalog.mjs';
import { saveCatalog, loadCatalog } from '../src/catalog/catalog-store.mjs';
import { previewCatalog } from '../src/catalog/workbench.mjs';
import { MODELS_URL } from '../src/catalog/metadata.mjs';

// Contract fixtures, not actual provider data or measured scores.
const date = '2026-01-02T00:00:00Z';
function rawModel() {
  return {
    id: 'test/model', canonical_slug: 'test/model-v1', name: 'test model', context_length: 32000,
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    top_provider: { max_completion_tokens: 4000 }, supported_parameters: ['tools'],
    pricing: { prompt: '0.0000004', completion: '0.0000016' },
    benchmarks: { artificial_analysis: { coding_index: 60 } },
  };
}
function endpoints() {
  return { data: { id: 'test/model', endpoints: [{
    model_id: 'test/model', provider_name: 'Mock', tag: 'mock/region', quantization: 'bf16',
    status: 0, supported_parameters: ['tools'], supports_tool_choice: { auto: true },
    context_length: 16000, max_completion_tokens: 8000, max_prompt_tokens: 12000,
    pricing: { prompt: '0.0000004', completion: '0.0000016' },
  }] } };
}
function fetchFixture(url) {
  return Promise.resolve(new Response(JSON.stringify(url === MODELS_URL ? { data: [rawModel()] } : endpoints()), {
    headers: { 'content-type': 'application/json' },
  }));
}

test('general priors use the intelligence index, never rename coding evidence or claim document quality', async () => {
  const raw = rawModel(); raw.benchmarks.artificial_analysis = { coding_index: null, intelligence_index: 61 };
  const models = normalizeModels({ data: [raw] }, date);
  assert.equal(models[0].quality, null); assert.equal(models[0].generalQuality.taskType, 'general');
  assert.match(models[0].generalQuality.evidenceScope, /not-document-quality/);
  assert.deepEqual(shortlist(models), []); assert.equal(shortlist(models, { taskType: 'general' }).length, 1);
  assert.equal(normalizeEndpoints(endpoints(), models[0], date)[0].generalQuality.score, 61);
  const catalog = await refreshCatalog({ taskType: 'general', now: () => date,
    fetchImpl: async (url) => new Response(JSON.stringify(url === MODELS_URL ? { data: [raw] } : endpoints()),
      { headers: { 'content-type': 'application/json' } }) });
  assert.equal(catalog.qualityTaskType, 'general'); assert.equal(catalog.shortlist[0].score, 61);
  assert.equal(catalog.candidates[0].quality, null);
  assert.deepEqual(shortlist(normalizeModels({ data: [rawModel()] }, date), { taskType: 'general' }), []);
  assert.throws(() => shortlist(models, { taskType: 'medicine' }), /unsupported-catalog-task-type/);
});

test('decimal prices convert per-token USD to micro-USD per million without float loss', () => {
  assert.equal(decimalCeil('0.0000004', 12), 400000);
  assert.equal(decimalCeil('4e-7', 12), 400000);
  assert.equal(decimalCeil('0.0000000000001', 12), 1);
  assert.equal(decimalCeil('0.0000011', 6), 2);
  for (const value of ['-1', 'NaN', 'Infinity', '', null, 0.1]) assert.throws(() => decimalCeil(value, 12));
  assert.throws(() => decimalCeil('999999999', 12), /overflow/);
});

test('price bound includes worst override, cache write, reasoning and request fee', () => {
  const price = priceUpperBound({
    prompt: '0.000001', completion: '0.000002', discount: 0.9,
    input_cache_write: '0.0000015', internal_reasoning: '0.000003', request: '0.001',
    overrides: [{ min_prompt_tokens: 100, prompt: '0.000005', completion: '0.000010' }],
  }, date, 'test');
  assert.equal(price.inputMicrosPerMillion, 6500000);
  assert.equal(price.outputMicrosPerMillion, 13000000);
  assert.equal(price.requestFeeMicros, 1000);
  assert.throws(() => priceUpperBound({ prompt: '0', completion: '0', unknown_fee: '0.1' }, date, 'test'));
  assert.throws(() => priceUpperBound({ prompt: '0' }, date, 'test'));
  assert.throws(() => priceUpperBound({ prompt: '0', completion: '0', discount: -1 }, date, 'test'));
});

test('AA score uses canonical identity, keeps missing evaluation date and attribution', () => {
  const [model] = normalizeModels({ data: [rawModel()] }, date);
  assert.equal(model.quality.modelId, 'test/model-v1');
  assert.equal(model.quality.evaluatedAt, null);
  assert.match(model.quality.attribution, /Artificial Analysis/);
  const raw = rawModel(); raw.benchmarks.artificial_analysis.coding_index = null;
  assert.equal(normalizeModels({ data: [raw] }, date)[0].quality, null);
});

test('endpoint normalization uses endpoint limits/prices and never grants trust', () => {
  const [model] = normalizeModels({ data: [rawModel()] }, date);
  const [candidate] = normalizeEndpoints(endpoints(), model, date);
  assert.equal(candidate.contextWindow, 16000);
  assert.equal(candidate.maxOutputTokens, 4000);
  assert.equal(candidate.maxInputTokens, 12000);
  assert.deepEqual(candidate.dataClasses, []);
  assert.equal(candidate.routingScope, 'specific-variant');
  assert.equal(candidate.modelId, 'test/model-v1');
  const raw = endpoints(); raw.data.endpoints[0].tag = 'mock';
  assert.equal(normalizeEndpoints(raw, model, date)[0].routingScope, 'base-provider-group');
});

test('endpoint identity mismatches, ambiguous tags and malformed prices fail closed', () => {
  const [model] = normalizeModels({ data: [rawModel()] }, date);
  const mismatch = endpoints(); mismatch.data.id = 'other/model';
  assert.throws(() => normalizeEndpoints(mismatch, model, date), /mismatch/);
  const ambiguous = endpoints(); ambiguous.data.endpoints.push(structuredClone(ambiguous.data.endpoints[0]));
  assert.throws(() => normalizeEndpoints(ambiguous, model, date), /ambiguous/);
  const unknownPrice = endpoints(); delete unknownPrice.data.endpoints[0].pricing.prompt;
  assert.equal(normalizeEndpoints(unknownPrice, model, date)[0].pricing, null);
});

test('refresh joins public metadata and cache round trip does not grant permissions', async () => {
  const catalog = await refreshCatalog({ fetchImpl: fetchFixture, now: () => date });
  assert.equal(catalog.shortlist.length, 1);
  assert.equal(catalog.candidates.length, 1);
  assert.equal(catalog.liveReady, false);
  const dir = await mkdtemp(join(tmpdir(), 'catalog-'));
  try {
    const path = join(dir, 'catalog.json');
    await saveCatalog(path, catalog);
    assert.deepEqual(await loadCatalog(path), catalog);
    const changed = structuredClone(catalog); changed.candidates[0].dataClasses = ['private'];
    await assert.rejects(saveCatalog(path, changed), /grant trust/);
    assert.deepEqual(await loadCatalog(path), catalog);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('preview is explicitly hypothetical, denies private data and rejects stale caches', async () => {
  const catalog = await refreshCatalog({ fetchImpl: fetchFixture, now: () => date });
  const preview = previewCatalog(catalog, { now: Date.parse(date) });
  assert.ok(preview.selection.selected);
  assert.equal(preview.actualSpendMicros, 0);
  assert.equal(preview.spendingProtectionActive, false);
  assert.deepEqual(catalog.candidates[0].dataClasses, []);
  assert.equal(previewCatalog(catalog, { dataClass: 'private', now: Date.parse(date) }).selection.selected, null);
  assert.equal(previewCatalog(catalog, { now: Date.parse('2026-02-01') }).selection.selected, null);
});

test('endpoint failures do not invent candidates; diagnostics do not echo raw failures', async () => {
  const catalog = await refreshCatalog({ now: () => date, fetchImpl: (url) => {
    if (url === MODELS_URL) return fetchFixture(url);
    throw new Error('secret remote body');
  } });
  assert.equal(catalog.candidates.length, 0);
  assert.equal(catalog.diagnostics.length, 1);
  assert.ok(!JSON.stringify(catalog).includes('secret'));
});
