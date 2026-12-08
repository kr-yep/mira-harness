import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchMetadata, MetadataError, MODELS_URL, endpointsUrl } from '../src/catalog/metadata.mjs';

const json = (body, init = {}) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, ...init });

test('metadata uses only GET, no credentials, no redirects and bounded official URLs', async () => {
  const value = await fetchMetadata(MODELS_URL, { fetchImpl: async (url, options) => {
    assert.equal(url, MODELS_URL);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.deepEqual(options.headers, { Accept: 'application/json' });
    assert.ok(options.signal);
    return json({ data: [] });
  } });
  assert.deepEqual(value, { data: [] });
  assert.equal(endpointsUrl('test/model:free'), 'https://openrouter.ai/api/v1/models/test/model%3Afree/endpoints');
});

test('offline mode refuses even public metadata requests', async () => {
  await assert.rejects(fetchMetadata(MODELS_URL, {
    offline: true, fetchImpl: () => assert.fail('offline must not fetch'),
  }), /offline/);
});

test('arbitrary hosts, inference URLs and encoded traversal are rejected before fetch', async () => {
  for (const url of ['http://localhost/secret', 'https://openrouter.ai/api/v1/chat/completions',
    'https://evil.test/api/v1/models', 'https://openrouter.ai/api/v1/models/%2e%2e/key/endpoints',
    'https://openrouter.ai/api/v1/models/test/model/endpoints?key=secret']) {
    await assert.rejects(fetchMetadata(url, { fetchImpl: () => assert.fail('must not fetch') }), /url-not-allowed/);
  }
});

test('HTTP failures do not expose remote response bodies or retry automatically', async () => {
  let calls = 0;
  await assert.rejects(fetchMetadata(MODELS_URL, { fetchImpl: async () => {
    calls++;
    return json({ error: 'secret echo' }, { status: 429 });
  } }), (error) => error instanceof MetadataError && error.status === 429 && !error.message.includes('secret'));
  assert.equal(calls, 1);
});

test('rejects wrong content type, malformed JSON and oversized bodies', async () => {
  for (const response of [new Response('html'), new Response('{', { headers: { 'content-type': 'application/json' } }), json('x'.repeat(200))]) {
    await assert.rejects(fetchMetadata(MODELS_URL, { maxBytes: 100, fetchImpl: async () => response }), MetadataError);
  }
});

test('deadline bounds non-cooperative transports and pre-abort makes no request', async () => {
  await assert.rejects(fetchMetadata(MODELS_URL, {
    timeoutMs: 10, fetchImpl: () => new Promise(() => {}),
  }), /timeout/);
  await assert.rejects(fetchMetadata(MODELS_URL, {
    signal: AbortSignal.abort(), fetchImpl: () => assert.fail('pre-abort must not fetch'),
  }), /timeout/);
});
