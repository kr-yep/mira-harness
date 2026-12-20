import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {edgeFreeDispatch} from '../src/runtime/delegation/edge-free.ts';

const reply = (model = 'nvidia/nemotron-3.5-lightning:free', cost = 0) => Response.json({
  model, choices: [{finish_reason: 'stop', message: {content: '[2]'}}],
  usage: {total_tokens: 12, cost},
});
const credentialReader = async () => 'fixture-key';
const counter = {used: 0, limit: 50, remaining: 50};
const key = quota => Response.json({data: {limit_remaining: null, free_model_daily_requests: quota}});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mira-edge-free-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  let attempt = 0;
  return {
    send(brief, fetchImpl, options = {}) {
      return edgeFreeDispatch('pi', brief, options.id ?? 'try-' + ++attempt, dir, options.reserve ?? 80, undefined, {
        credentialReader: options.reader ?? credentialReader,
        fetchImpl: async (url, init) => init.method === 'GET' && url.endsWith('/key')
          ? key(options.quota ?? counter) : fetchImpl(url, init),
      });
    },
    attempts() {
      const db = new DatabaseSync(join(dir, 'openrouter-free.sqlite'), {readOnly: true});
      try {
        return db.prepare('SELECT completed FROM free_attempts ORDER BY at,id').all().map(row => row.completed);
      } finally { db.close(); }
    },
  };
}

test('free selection sends only the caller evidence and returns actual model usage', async t => {
  const f = fixture(t);
  const brief = 'Select pear. 1 apple, 2 pear, 3 kiwi';
  const fetchImpl = async (url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(init.redirect, 'error');
    const body = JSON.parse(init.body);
    assert.equal(body.model, 'openrouter/free');
    assert.deepEqual(body.messages, [{role: 'user', content: brief}]);
    assert.equal(body.tools, undefined);
    assert.equal(body.models, undefined);
    assert.deepEqual(body.provider, {
      allow_fallbacks: false,
      data_collection: 'deny',
      max_price: {prompt: 0, completion: 0, request: 0},
    });
    return reply();
  };
  const {timings,...receipt}=await f.send(brief,fetchImpl);
  assert.deepEqual(receipt,
    {response:'[2]',model:'nvidia/nemotron-3.5-lightning:free',tokens:12,cache:null,cost:0});
  assert.deepEqual(Object.keys(timings),['request','prepare','settle']);
  assert.ok(Object.values(timings).every(ms=>Number.isInteger(ms)&&ms>=0));
  assert.deepEqual(f.attempts(), [1]);
});

test('provider rejection and unknown POST each keep their attempt and block a resend', async t => {
  const f = fixture(t);
  let index = 0;
  for (const [makeResponse, state, message] of [
    [() => new Response('quota', {status: 429}), 'failed', 'edge-free-http-429'],
    [() => new Response('unknown', {status: 502}), 'unconfirmed', 'edge-free-outcome-unconfirmed'],
    [() => { throw Error('upstream internal details'); }, 'unconfirmed', 'edge-free-outcome-unconfirmed'],
  ]) {
    let calls = 0;
    const id = 'case-' + ++index;
    const fetchImpl = async () => { calls++; return makeResponse(); };
    await assert.rejects(f.send('test', fetchImpl, {id}), {message, state});
    await assert.rejects(f.send('test', fetchImpl, {id}), {message: 'duplicate-free-attempt', state: 'not-started'});
    assert.equal(calls, 1);
  }
  assert.deepEqual(f.attempts(), [0, 0, 0]);
});

test('missing credential prevents sending and sanitizes the error', async t => {
  const f = fixture(t);
  const fetchImpl = async () => assert.fail('unexpected network request');
  await assert.rejects(f.send('test', fetchImpl, {
    reader: async () => { throw Error('CLI internal details'); },
  }), {message: 'pi-openrouter-credential-unavailable', state: 'not-started'});
});

test('mismatched model or nonzero price suppresses the result', async t => {
  const f = fixture(t);
  for (const [model, cost] of [['fixture/selector', 0], ['nvidia/nemotron-3.5-lightning:free', 0.001]]) {
    await assert.rejects(f.send('test', async () => reply(model, cost)),
      {message: 'edge-free-model-or-price-unverified', state: 'unconfirmed'});
  }
});

test('missing provider counter and quota reached both stop before POST', async t => {
  const f = fixture(t);
  const fetchImpl = async () => assert.fail('unexpected model request');
  await assert.rejects(f.send('test', fetchImpl, {quota: {}}),
    {message: 'edge-free-quota-unavailable', state: 'not-started'});
  await assert.rejects(f.send('test', fetchImpl, {quota: {used: 40, limit: 50, remaining: 10}}),
    {message: 'edge-free-reserve-reached', state: 'not-started'});
  await f.send('test', async () => reply(), {quota: {used: 39, limit: 50, remaining: 11}});
  await assert.rejects(f.send('test', fetchImpl, {quota: {used: 39, limit: 50, remaining: 11}}),
    {message: 'free-daily-limit', state: 'not-started'});
});
