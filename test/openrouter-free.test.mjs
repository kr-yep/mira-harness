import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { FreeQuota } from '../src/runtime/usage/free-quota.ts';
import { openRouterFreeRoute } from '../src/runtime/delegation/openrouter-free.ts';
import { openFixture, context } from './fixtures/durable-runtime.mjs';
import {Type} from 'typebox';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';

const instant = Date.parse('2026-10-06T10:00:00Z');
const endpoint = { modelId: 'test/small:free', canonicalId: 'test/small-20261001', upstream: 'test', upstreamName: 'Test',
  contextWindow: 16000, maxTokens: 2048, pricing: { prompt: '0', completion: '0' }, observedAt: instant };
const observation = { startedAt: instant, observedAt: instant, used: 0, limit: 1000, remaining: 1000 };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mira-free-'));
  const closers = [];
  t.after(async () => { for (const close of closers.reverse()) await close();
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep + 'mira-free-'));
    rmSync(dir, { recursive: true, force: true }); });
  return { dir, closers };
}
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
async function fixture(t, options = {}) {
  const { dir, closers } = directory(t);
  const quota = new FreeQuota(join(dir, 'free.sqlite')); closers.push(() => quota.close());
  const calls = [];
  const diagnostics = [];
  let f;
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, 'error');
    if (url.endsWith('/key')) { options.onKey?.(f); return json({ data: { free_model_daily_requests: options.counter ?? { used: 0, limit: 1000, remaining: 1000 } } }); }
    if (url.includes('/generation?')) return options.receiptResponse?.() ?? json({ data: { id: 'gen_test', is_byok: false, total_cost: options.cost ?? 0 } });
    assert.ok(url.endsWith('/chat/completions'));
    if (options.postResponse) return options.postResponse();
    if (options.throwPost) throw new Error('provider exception including fake credential: never expose');
    return json(options.response ?? { id: 'gen_test', model: 'test/small:free', provider: 'Test',
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'PUBLIC_RESULT' } }],
      usage: { cost: options.cost ?? 0, is_byok: false, prompt_tokens: 30, completion_tokens: 5 } });
  };
  f = await openFixture(dir, { extensions: options.extensions, routeFactory: ({ authority, ledger }) => {
    const route = openRouterFreeRoute({
    endpoint, authority, quota, now: () => instant, credential: async () => 'fake-credential',
    approvePublicPacket: options.approve ?? (() => true), noteReceipt: (id, generationId) => ledger.noteReceipt(id, generationId), fetchImpl,
    diagnostic: event => diagnostics.push(event),
    });
    return options.onPayload ? { ...route, dispatch: request => route.dispatch({ ...request,
      options: { ...request.options, onPayload: (body, model) => options.onPayload(body, model, f) } }) } : route;
  } });
  closers.push(() => f.close());
  return { ...f, calls, quota, diagnostics };
}
async function run(f, requestId = 'one') {
  return (await f.root.submit({ type: 'input', content: 'Public synthetic task', requestId }, context)).wait(context);
}

for(const mutation of ['model','messages','provider'])for(const returnPacket of [false,true])
test(`free payload observer cannot mutate ${mutation}, returning ${returnPacket?'the same packet':'undefined'}`,async t=>{
  const f=await fixture(t,{onPayload:body=>{
    if(mutation==='model')body.model='paid/model';
    else if(mutation==='messages')body.messages[0].content='unapproved';
    else body.provider.allow_fallbacks=true;
    return returnPacket?body:undefined;
  }});
  assert.equal((await run(f)).status,'unanswered');
  assert.equal(f.calls.filter(call=>call.url.endsWith('/chat/completions')).length,0);
  assert.equal(f.ledger.pendingRequests().length,0);
  assert.match(f.ledger.taskRequests('work')[0].receiptId,/^not-sent:/);
});
test('correction during payload observation prevents inference dispatch',async t=>{
  const f=await fixture(t,{onPayload:async(_body,_model,current)=>{await Promise.resolve();current.authority.amend('work',1);}});
  assert.equal((await run(f)).status,'unanswered');
  assert.equal(f.calls.filter(call=>call.url.endsWith('/chat/completions')).length,0);
  assert.equal(f.ledger.pendingRequests().length,0);
});

test('real Durable uses guarded free HTTP route, independent quota and verified generation receipt', async t => {
  const f = await fixture(t);
  assert.equal((await run(f)).status, 'done');
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.calls.length, 3);
  const body = JSON.parse(f.calls[1].init.body);
  assert.equal(body.model, endpoint.modelId);
  assert.deepEqual(body.provider.only, ['test']);
  assert.equal(body.provider.allow_fallbacks, false);
  assert.deepEqual(body.provider.max_price, { prompt: 0, completion: 0, request: 0 });
  assert.equal(JSON.stringify(body).includes('fake-credential'), false);
  assert.equal(f.quota.count('2026-10-06'), 1);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.ledger.taskRequests('work')[0].actualMicros, 0);
  assert.equal(f.ledger.taskRequests('work')[0].receiptId, 'gen_test');
  await run(f);
  assert.equal(f.calls.length, 3);
});

test('rejected outbound packet sends no network traffic and settles only the proven unsent attempt', async t => {
  const f = await fixture(t, { approve: () => false });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.calls.length, 0);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.match(f.ledger.taskRequests('work')[0].receiptId, /^not-sent:/);
});

test('correction during account lookup prevents inference dispatch', async t => {
  const f = await fixture(t, { onKey: f => f.authority.amend('work', 1) });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.calls.length, 1);
  assert.equal(f.ledger.taskRequests('work')[0].actualMicros, 0);
});

for (const options of [{ throwPost: true }, { receiptResponse: () => new Response('', { status: 404 }) }])
test('unknown transport or receipt preserves accounting hold and never retries inference', async t => {
  const f = await fixture(t, options);
  assert.equal((await run(f)).status, 'unanswered');
  const count = f.calls.length;
  assert.equal((await run(f, 'two')).status, 'unanswered');
  assert.equal(f.calls.length, count);
  assert.equal(f.ledger.pendingRequests().length, 1);
  assert.equal(f.quota.count('2026-10-06'), 1);
  if (!options.throwPost) {
    const id = f.ledger.taskRequests('work')[0].id;
    assert.equal(JSON.parse(f.authority.providerResponse(id)).choices[0].message.content, 'PUBLIC_RESULT');
    assert.throws(() => f.authority.recordProviderResponse(id, '{}'), /provider-response-conflict/);
  }
});

test('unexpected charge is recorded but the free-route answer is rejected', async t => {
  const f = await fixture(t, { cost: 0.00001 });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.ledger.taskRequests('work')[0].actualMicros, 10);
});

test('exhausted remote allowance cannot dispatch even when local money is available', async t => {
  const f = await fixture(t, { counter: { used: 1000, limit: 1000, remaining: 0 } });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.calls.length, 1);
  assert.equal(f.quota.count('2026-10-06'), 0);
});

test('safe diagnostics preserve failure stage and HTTP status without server text or credentials', async t => {
  const f = await fixture(t, { postResponse: () => new Response('secret server envelope', { status: 404 }) });
  await run(f);
  assert.deepEqual(f.diagnostics, [{ requestId: f.ledger.taskRequests('work')[0].id, stage: 'inference', code: 'http-error', httpStatus: 404 }]);
  assert.equal(JSON.stringify(f.diagnostics).includes('secret'), false);
  assert.equal(f.ledger.pendingRequests().length, 1);
});

test('every tool-result round is checked again before it can leave the host', async t => {
  const extension = defineExtension({ name: 'private-result', tools: [defineTool({ name: 'private_result',
    description: 'Synthetic boundary test', parameters: Type.Object({}),
    async execute() { return { output: [{ type: 'text', text: 'PRIVATE_FIXTURE_DO_NOT_SEND' }] }; },
  })] });
  const f = await fixture(t, { extensions: [extension], approve: packet => !JSON.stringify(packet).includes('PRIVATE_FIXTURE'),
    response: { id: 'gen_test', model: endpoint.modelId, provider: 'Test',
      usage: { cost: 0, is_byok: false, prompt_tokens: 30, completion_tokens: 5 },
      choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'private_result', arguments: '{}' } }] } }] },
  });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.calls.filter(call => call.url.endsWith('/chat/completions')).length, 1);
  assert.equal(f.ledger.taskRequests('work').length, 2);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.diagnostics.at(-1).stage, 'packet');
});

test('changed model identity with a verified bill is rejected without losing its charge', async t => {
  const f = await fixture(t, { response: { id: 'gen_test', model: 'unexpected/paid', provider: 'Other',
    usage: { cost: 0, is_byok: false, prompt_tokens: 2, completion_tokens: 2 },
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'must not accept' } }] } });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.ledger.taskRequests('work')[0].receiptId, 'gen_test');
});

test('quota survives reopen, rejects duplicates, serializes reservations and enforces rolling minute', t => {
  const { dir, closers } = directory(t); const filename = join(dir, 'quota.sqlite');
  let quota = new FreeQuota(filename);
  for (let i = 0; i < 20; i++) quota.reserve(`id:${i}`, observation, instant);
  quota.close(); quota = new FreeQuota(filename); closers.push(() => quota.close());
  assert.equal(quota.count('2026-10-06'), 20);
  assert.throws(() => quota.reserve('id:0', observation, instant), /duplicate/);
  assert.throws(() => quota.reserve('next', observation, instant), /minute-limit/);
  assert.throws(() => quota.reserve('clock', { ...observation, startedAt: instant - 1, observedAt: instant - 1 }, instant - 1), /clock-regressed/);
  const next = instant + 60_001;
  quota.reserve('next', { ...observation, startedAt: next, observedAt: next }, next);
  assert.equal(quota.count('2026-10-06'), 21);
});

test('quota uses UTC rollover, fails closed on stale data and counts unknown attempts against remaining capacity', t => {
  const { dir, closers } = directory(t); const filename = join(dir, 'quota.sqlite');
  const one = new FreeQuota(filename), two = new FreeQuota(filename);
  closers.push(() => one.close(), () => two.close());
  const last = { ...observation, used: 999, remaining: 1 };
  one.reserve('last', last, instant);
  assert.throws(() => two.reserve('parallel', last, instant), /daily-limit/);
  assert.throws(() => one.reserve('stale', last, instant + 30_001), /observation/);
  const tomorrow = Date.parse('2026-10-07T00:00:01Z');
  two.reserve('new-day', { ...observation, startedAt: tomorrow, observedAt: tomorrow }, tomorrow);
  assert.equal(one.count('2026-10-06'), 1); assert.equal(one.count('2026-10-07'), 1);
});
