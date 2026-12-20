import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {BudgetLedger} from '../src/usage/budget.mjs';
import {edgePaidDispatch} from '../src/runtime/delegation/edge-paid.ts';

const model = 'deepseek/deepseek-v4.1-flash';
const generationId = 'gen-fixture';
const now = () => Date.UTC(2026, 11, 19);
const brief = 'Select the pear line. 1 apple, 2 pear';
const defaultLimits = {perCallMicros: 10_000, monthlyMicros: 35_000};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'mira-edge-paid-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  let posts = 0;
  return {
    get posts() { return posts; },
    send(id, options = {}) {
      return edgePaidDispatch('mock-pi', options.brief ?? brief, id, directory,
        {...(options.limits ?? defaultLimits), task: options.task ?? 'edge-l1-extraction'}, undefined, {
        now, credentialReader: async () => 'mock-key',
        fetchImpl: async (url, init) => {
          const {pathname, search} = new URL(url);
          if (pathname.endsWith('/key')) return Response.json({data: {limit_remaining: options.allowance ?? null}});
          if (pathname.endsWith('/credits')) return Response.json({data: {total_credits: options.credits ?? 5, total_usage: 0}});
          if (pathname.endsWith('/generation')) {
            assert.equal(search, '?id=' + generationId);
            return Response.json({data: {id: generationId, is_byok: options.byok ?? false, total_cost: options.cost ?? 0.0001}});
          }
          assert.equal(pathname, '/api/v1/chat/completions');
          posts++;
          if (options.despatch) return options.despatch(init);
          const request = JSON.parse(init.body);
          assert.equal(request.model, model);
          assert.deepEqual(request.messages, [{role: 'user', content: options.brief ?? brief}]);
          assert.equal(request.tools, undefined);
          assert.equal(request.max_tokens, 512);
          assert.deepEqual(request.reasoning, {effort: 'none'});
          assert.deepEqual(request.provider, {
            allow_fallbacks: false, require_parameters: true, data_collection: 'deny',
            max_price: {prompt: 0.20, completion: 0.80, request: 0},
          });
          return Response.json({id: generationId, model,
            choices: [{finish_reason: options.finish ?? 'stop', message: {content: '[2]'}}],
            usage: {total_tokens: 37,prompt_tokens_details: {cached_tokens: 7}}});
        },
      });
    },
    read() {
      const ledger = new BudgetLedger(join(directory, 'edge-openrouter-paid.sqlite'), {limitMicros: defaultLimits.monthlyMicros, ownerLimit: true});
      try { return ledger.taskRequests('edge-l1-extraction'); } finally { ledger.close(); }
    },
  };
}

test('credits, key allowance and per-call budget reject before inference', async t => {
  const f = fixture(t);
  await assert.rejects(f.send('credits', {credits: 0}), {state: 'not-started', message: 'edge-paid-account-limit'});
  await assert.rejects(f.send('allowance', {allowance: 0}), {state: 'not-started', message: 'edge-paid-account-limit'});
  await assert.rejects(f.send('quote', {limits: {perCallMicros: 100, monthlyMicros: 1000}}),
    {state: 'not-started', message: 'edge-paid-per-call-limit'});
  assert.equal(f.posts, 0);
});

test('settles complete and truncated responses against actual provider billing', async t => {
  const f = fixture(t);
  const {timings,...answer}=await f.send('answer');
  assert.deepEqual(answer,{response:'[2]',model,tokens:37,cache:7,cost:0.0001});
  assert.deepEqual(Object.keys(timings),['prepare','request','settle']);
  assert.ok(Object.values(timings).every(ms=>Number.isInteger(ms)&&ms>=0));
  await assert.rejects(f.send('truncated',{finish:'length'}),error=>{
    assert.equal(error.state,'failed');
    assert.equal(error.message,'edge-paid-length');
    const {timings,...receipt}=error.receipt;
    assert.deepEqual(receipt,{model,tokens:37,cache:7,cost:0.0001});
    assert.ok(timings.request>=0);
    return true;
  });
  assert.deepEqual(f.read().map(r => [r.actualMicros, r.receiptId]), [[100, generationId], [100, generationId]]);
  assert.equal(f.posts, 2);
});

test('the inline credit bill settles a dated model without waiting for the generation index', async t => {
  const f = fixture(t);
  const result = await f.send('inline', {despatch: () => Response.json({
    id: 'gen-new', model: model + '-20260910', choices: [{finish_reason: 'stop', message: {content: '[2]'}}],
    usage: {total_tokens: 587, cost: 0.00019674, is_byok: false},
  })});
  assert.equal(result.cost, 0.00019674);
  assert.equal(f.read()[0].actualMicros, 197);
});

test('unknown POST is never replayed and reserves remaining monthly headroom', async t => {
  const f = fixture(t);
  const limits = {perCallMicros: 1000, monthlyMicros: 1000};
  const despatch = () => { throw Error('unknown network result'); };
  await assert.rejects(f.send('unknown', {limits, despatch}), {state: 'unconfirmed', message: 'edge-paid-billing-unconfirmed'});
  await assert.rejects(f.send('unknown', {limits}), {state: 'not-started', message: 'edge-paid-duplicate-request'});
  await assert.rejects(f.send('new', {limits}), {state: 'not-started', message: 'edge-paid-monthly-budget'});
  assert.equal(f.read()[0].actualMicros, null);
  assert.equal(f.posts, 1);
});

test('all chunks of one dispatch share the same task allowance', async t => {
  const f = fixture(t);
  const limits = {perCallMicros: 700, monthlyMicros: 3000};
  await f.send('first', {limits});
  await assert.rejects(f.send('second', {limits}), {message: 'edge-paid-task-budget'});
  await f.send('other', {limits, task: 'separate'});
  assert.equal(f.posts, 2);
});

test('BYOK billing leaves the hold and blocks further paid requests', async t => {
  const f = fixture(t);
  await assert.rejects(f.send('byok', {byok: true}), {state: 'unconfirmed', message: 'edge-paid-billing-unconfirmed'});
  assert.equal(f.read()[0].actualMicros, null);
  await assert.rejects(f.send('later'), {state: 'not-started', message: 'edge-paid-billing-discrepancy'});
  assert.equal(f.posts, 1);
});

test('an overrun is recorded before further requests stop', async t => {
  const f = fixture(t);
  await assert.rejects(f.send('overrun',{cost:0.002}),error=>{
    assert.equal(error.state,'failed');
    assert.equal(error.message,'edge-paid-unexpected-model-or-cost');
    assert.equal(error.receipt.cost,0.002);
    return true;
  });
  assert.deepEqual(f.read().map(r => r.actualMicros), [2000]);
  await assert.rejects(f.send('later'), {state: 'not-started', message: 'edge-paid-billing-discrepancy'});
  assert.equal(f.posts, 1);
});
