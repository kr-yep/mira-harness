import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import {createModels,fauxAssistantMessage,fauxToolCall} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import { defineExtension, defineTool, hook, GenerationTask, ToolTask } from '@earendil-works/pi-durable';
import { openFixture, context, guardProbe } from './fixtures/durable-runtime.mjs';
import { admissionRegistry } from '../src/runtime/usage/durable-admission.ts';
import { mainToolGuard } from '../src/runtime/main/main-tool-guard.ts';

// Exercise the same RegistryReader boundary with a stable task/phase ID, including replay
// after a synchronous failure that Durable would otherwise retain as a terminal outcome.
function boundary(f, options = {}) {
  const models = createModels(); models.setProvider(f.faux.provider);
  const model = models.getModel('faux', 'faux-1');
  const task = { definition: { phases: { send: async (_record, runtime) => {
    await runtime.models.completeSimple(options.changed ? { ...model, api: 'changed-api' } : model,
      { messages: [] }, options.signal ? { signal: options.signal } : undefined);
  } }, abort: async () => {} } };
  const snapshot = { task: () => task };
  const registry = admissionRegistry({ snapshot: () => snapshot }, f.policy);
  return () => registry.snapshot().task('synthetic').definition.phases.send(
    { id: 'presend', state: { checkpoint: { phase: 'send' } } },
    { conversationId: f.root.id, models }, context);
}

test('recordIntent failure is durably not-dispatched and releases only the new reservation', async t => {
  const f = await fixture(t);
  f.ledger.openTask('unrelated', { limitMicros: 20 });
  f.ledger.reserve({ id: 'old-unknown', period: '2026-10', task: 'unrelated', maxCostMicros: 20 });
  f.authority.recordIntent = () => { throw Error('injected-intent-failure'); };
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(f.ledger.pendingRequests().map(row => row.id), ['old-unknown']);
  const [request] = f.ledger.taskRequests('work');
  assert.equal(request.actualMicros, 0);
  assert.match(request.receiptId, /^not-dispatched:/);
  assert.equal(f.authority.requestDecision(request.id).outcome, 'not-completed');
  assert.equal(f.authority.unresolvedRequests('work').length, 0);
  assert.throws(() => f.authority.recordResponse(request.id, '{}'), /request-not-dispatched/);
});

test('assertCurrent failure after committed intent releases only its unsent hold', async t => {
  const f = await fixture(t), original = f.authority.recordIntent.bind(f.authority);
  f.authority.recordIntent = (...args) => { original(...args); f.authority.amend('work', 1); };
  await assert.rejects(boundary(f)(), /stale-work/);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.authority.unresolvedRequests('work').length, 0);
  assert.equal(f.faux.state.callCount, 0);
});

test('committed intent then synchronous failure is fenced by its nonce and never resent on reopen', async t => {
  const dir = directory(t); let f = await openFixture(dir);
  try {
    const original = f.authority.recordIntent.bind(f.authority);
    f.authority.recordIntent = (...args) => { original(...args); throw Error('after-intent-commit'); };
    await assert.rejects(boundary(f)(), /after-intent-commit/);
    assert.equal(f.ledger.pendingRequests().length, 0);
    await f.close(); f = await openFixture(dir);
    await assert.rejects(boundary(f)(), /request-not-dispatched/);
    await assert.rejects(boundary(f, { changed: true })(), /request-replay-conflict/);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.taskRequests('work').length, 1);
  } finally { await f.close(); }
});

test('stale binding immediately after reserve releases unsent hold and cannot revive cancelled work', async t => {
  const dir = directory(t); let f = await openFixture(dir);
  try {
    const reserve = f.ledger.reserve.bind(f.ledger);
    f.ledger.reserve = input => { const result = reserve(input); f.authority.cancel('work', 1); return result; };
    await assert.rejects(boundary(f)(), /stale-work/);
    assert.equal(f.ledger.pendingRequests().length, 0);
    await f.close(); f = await openFixture(dir);
    await assert.rejects(boundary(f)(), /stale-work/);
    assert.equal(f.authority.create('work').state, 'cancelled');
    assert.equal(f.faux.state.callCount, 0);
  } finally { await f.close(); }
});

test('abort after intent but before dispatch proves zero usage', async t => {
  const f = await fixture(t), controller = new AbortController();
  const original = f.authority.recordIntent.bind(f.authority);
  f.authority.recordIntent = (...args) => { original(...args); controller.abort(Error('injected-abort')); };
  await assert.rejects(boundary(f, { signal: controller.signal })(), /injected-abort/);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.faux.state.callCount, 0);
});

test('synchronous dispatch throw remains unknown across reopen and prevents any second invocation', async t => {
  const dir = directory(t); let calls = 0;
  const policy = { dispatch: () => { calls++; throw Error('sync-dispatch-failure'); } };
  let f = await openFixture(dir, { policy });
  try {
    await assert.rejects(boundary(f)(), /sync-dispatch-failure/);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
    assert.equal(f.authority.unresolvedRequests('work').length, 1);
    await f.close(); f = await openFixture(dir, { policy });
    await assert.rejects(boundary(f)(), /unknown-request-needs-reconciliation/);
    assert.equal(calls, 1);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  } finally { await f.close(); }
});

test('proof persisted before failed settlement supports safe cleanup replay after reopen', async t => {
  const dir = directory(t); let f = await openFixture(dir);
  try {
    f.authority.recordIntent = () => { throw Error('intent-failure'); };
    f.ledger.settle = () => { throw Error('settlement-unavailable'); };
    await assert.rejects(boundary(f)(), /settlement-unavailable/);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
    await f.close(); f = await openFixture(dir);
    await assert.rejects(boundary(f)(), /request-not-dispatched/);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 0);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.taskRequests('work').length, 1);
  } finally { await f.close(); }
});

test('proof write failure retains hold and replay cannot infer safety from absent intent', async t => {
  const f = await fixture(t);
  f.authority.recordIntent = () => { throw Error('intent-failure'); };
  f.authority.recordNotDispatched = () => { throw Error('proof-unavailable'); };
  await assert.rejects(boundary(f)(), /proof-unavailable/);
  await assert.rejects(boundary(f)(), /unknown-request-needs-reconciliation/);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  assert.equal(f.faux.state.callCount, 0);
});

test('intent ownership conflict cannot release an unknown hold', async t => {
  const f = await fixture(t);
  f.authority.recordIntent = (id, hash, binding) => {
    // Simulate another writer winning the intent insert; it does not own our nonce.
    Object.getPrototypeOf(f.authority).recordIntent.call(f.authority, id, hash, binding);
    throw Error('intent-conflict');
  };
  await assert.rejects(boundary(f)(), /request-presend-conflict/);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  assert.equal(f.authority.unresolvedRequests('work').length, 1);
  assert.equal(f.faux.state.callCount, 0);
});

test('cleanup checks the exact reserved amount before settlement', async t => {
  const f = await fixture(t), taskRequests = f.ledger.taskRequests.bind(f.ledger);
  f.authority.recordIntent = () => { throw Error('intent-failure'); };
  f.ledger.taskRequests = task => taskRequests(task).map(row => ({ ...row, reservedMicros: row.reservedMicros + 1 }));
  await assert.rejects(boundary(f)(), /request-ledger-mismatch/);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  f.ledger.taskRequests = taskRequests;
  await assert.rejects(boundary(f)(), /request-not-dispatched/);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.equal(f.faux.state.callCount, 0);
});

function directory(t, beforeCleanup = async () => {}) {
  const path = mkdtempSync(join(tmpdir(), 'mira-durable-'));
  t.after(async () => { await beforeCleanup(); assert.ok(resolve(path).startsWith(resolve(tmpdir()) + '\\mira-durable-') || resolve(path).startsWith(resolve(tmpdir()) + '/mira-durable-')); rmSync(path, { recursive: true, force: true }); });
  return path;
}
async function fixture(t, options) {
  let f;
  const dir = directory(t, () => f?.close());
  f = await openFixture(dir, options);
  return f;
}
async function run(f, requestId = 'message-1', content = 'Do the test work') {
  return (await f.root.submit({ type: 'input', content, requestId }, context)).wait(context);
}

test('real Durable SQLite lifecycle reserves, settles and deduplicates a repeated submission', async t => {
  const f = await fixture(t);
  const result = await run(f);
  assert.equal(result.status, 'done');
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 10);
  assert.equal((await run(f)).id, result.id);
  assert.equal(f.faux.state.callCount, 1);
});

test('a throwing beforeRequest hook cannot bypass an exhausted budget', async t => {
  const extension = defineExtension({ name: 'throw-hook', hooks: [hook(GenerationTask, {
    beforeRequest() { throw new Error('injected-hook-failure'); },
  })] });
  const f = await fixture(t, { extensions: [extension], policy: { quote: () => 101 } });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.ledger.pendingRequests().length, 0);
  assert.ok(f.reports.some(error => error.message === 'injected-hook-failure'));
});

test('normal and retry calls reserve independently and disable provider internal retries', async t => {
  const observed = [];
  const f = await fixture(t, { settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, stream: { maxRetries: 4 } },
    responses: [(_ctx, options) => { observed.push(options.maxRetries); return fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 rate limit' }); },
      (_ctx, options) => { observed.push(options.maxRetries); return fauxAssistantMessage('recovered'); }] });
  assert.equal((await run(f)).status, 'done');
  assert.equal(f.ledger.taskRequests('work').length, 2);
  assert.deepEqual(observed, [0, 0]);
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 20);
});

test('unknown billing blocks automatic retry even with remaining budget', async t => {
  const f = await fixture(t, { policy: { quote: () => 10, receipt: () => undefined },
    settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
    responses: [fauxAssistantMessage('', { stopReason: 'error', errorMessage: '429 rate limit' }), fauxAssistantMessage('must not run')] });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 10);
});

test('same text with a different requestId is a new message', async t => {
  const f = await fixture(t, { responses: [fauxAssistantMessage('one'), fauxAssistantMessage('two')] });
  const one = await run(f, 'one'); const two = await run(f, 'two');
  assert.notEqual(one.id, two.id);
  assert.equal(f.faux.state.callCount, 2);
});

test('reopening completed work is read-only and preserves deduplication', async t => {
  const dir = directory(t); let f = await openFixture(dir);
  try { const first = await run(f); await f.close(); f = await openFixture(dir);
    assert.equal((await run(f)).id, first.id);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.snapshot('2026-10').committedMicros, 10);
  } finally { await f.close(); }
});

test('late response after correction is charged but cannot become an accepted answer', async t => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const delayed = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { responses: [async () => { started(); await delayed; return fauxAssistantMessage('obsolete'); }] });
  const result = run(f);
  await entered;
  f.authority.amend('work', 1);
  release();
  assert.equal((await result).status, 'unanswered');
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 10);
  assert.throws(() => f.authority.bind(`fixture:${f.root.id}`, { workId: 'work', revision: 2 }), /binding-conflict/);
});

test('correction during beforeTool blocks actual tool execution', async t => {
  let called = 0, f;
  const extension = defineExtension({ name: 'tool-check',
    tools: [defineTool({ name: 'touch', description: 'Count a test invocation', parameters: Type.Object({}),
      async execute() { called++; return { content: [{ type: 'text', text: 'done' }] }; } })],
    hooks: [hook(ToolTask, { beforeTool() { f.authority.amend('work', 1); } })] });
  f = await fixture(t, { extensions: [extension], responses: [fauxAssistantMessage(fauxToolCall('touch', {}), { stopReason: 'toolUse' })] });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(called, 0);
});

test('cancelled work is not revived by a new submission or create call', async t => {
  const f = await fixture(t);
  f.authority.cancel('work', 1);
  assert.equal(f.authority.create('work').state, 'cancelled');
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
  await f.root.abort(context);
});

test('an unbound conversation cannot send a request', async t => {
  const f = await fixture(t);
  const child = await f.harness.createConversation({ ownership: { kind: 'ownerless' },
    agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, context);
  const answer = await (await child.submit({ type: 'input', content: 'not authorized' }, context)).wait(context);
  assert.equal(answer.status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
});

test('manual compaction also reserves before model transport', async t => {
  let quote = 60;
  const f = await fixture(t, { policy: { quote: () => quote }, settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
    responses: [fauxAssistantMessage('First answer '.repeat(100)), fauxAssistantMessage('Second answer '.repeat(100))] });
  await run(f, 'a', 'First source '.repeat(100));
  await run(f, 'b', 'Second source '.repeat(100));
  quote = 101;
  const id = await f.root.compact(undefined, context);
  const task = await f.harness.waitForTask(id, context);
  assert.equal(task.state.outcome.status, 'faulted');
  assert.equal(f.faux.state.callCount, 2);
  assert.match(task.state.outcome.error.message, /monthly-budget/);
  quote = 60;
  f.faux.appendResponses([fauxAssistantMessage('Verified synthetic summary')]);
  const retry = await f.root.compact(undefined, context);
  assert.equal((await f.harness.waitForTask(retry, context)).state.outcome.status, 'completed');
  assert.equal(f.faux.state.callCount, 3);
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 30);
});

test('concurrent independent work shares one budget reservation pool', async t => {
  let release, started;
  const entered = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { responses: [async () => { started(); await pending; return fauxAssistantMessage('first'); }] });
  const first = run(f);
  await entered;
  f.authority.create('second'); f.ledger.openTask('second', { limitMicros: 100 });
  const other = await f.harness.createConversation({ ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } }, context);
  f.authority.bind(`fixture:${other.id}`, { workId: 'second', revision: 1 });
  const second = await (await other.submit({ type: 'input', content: 'second' }, context)).wait(context);
  assert.equal(second.status, 'unanswered');
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  release(); assert.equal((await first).status, 'done');
});

async function crashAt(t, dir, mode) {
  const child = fork(new URL('./fixtures/durable-crash-child.mjs', import.meta.url), [dir, mode],
    { execArgv: ['--experimental-strip-types'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
  const ended = once(child, 'exit');
  try {
    const reached = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15000) }).then(([message]) => message.label),
      ended.then(() => { throw new Error(`Crash fixture exited early: ${errors}`); }),
    ]);
    assert.equal(reached, {cached:'response-persisted',pending:'transport-entered','tool-guard':'guard-blocked'}[mode]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await ended;
  }
}

test('duplicate tool rejection is derived again after a crash before the error commit', {timeout:20000}, async t=>{
  const dir=directory(t);
  await crashAt(t,dir,'tool-guard');
  const f=await openFixture(dir,{extensions:[guardProbe,mainToolGuard(false,async ctx=>(await f.root.context(ctx)).messages)]});
  try{
    f.harness.resume();await f.root.waitForIdle(context);
    const {messages}=await f.root.context(context),results=messages.filter(m=>m.role==='toolResult');
    assert.deepEqual(results.map(m=>[m.toolCallId,m.isError]),[['repeat-1',false],['repeat-2',false],['repeat-3',true]]);
    assert.match(results[2].content[0].text,/loop-guard: repeated identical tool call/);
    assert.equal(f.faux.state.callCount,1,'only the final answer is generated after restart');
  }finally{await f.close();}
});

test('forced process termination preserves unknown hold and prevents resend on resume', { timeout: 20000 }, async t => {
  const dir = directory(t);
  await crashAt(t, dir, 'pending');
  const f = await openFixture(dir);
  try {
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
    f.harness.resume(); await f.root.waitForIdle(context);
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
    const submission = await f.root.submit({ type: 'input', content: 'crash test', requestId: 'crash-message' }, context);
    assert.equal((await submission.wait(context)).status, 'unanswered');
  } finally { await f.close(); }
});

// pi-durable 1.5 (spec 8.3): a request in flight when the host stopped is a failed attempt, never a resend; the saved
// response is not replayed into the conversation. The charge stays committed once and nothing is left pending.
test('forced crash after saved response is not resent and keeps its single charge', { timeout: 20000 }, async t => {
  const dir = directory(t);
  await crashAt(t, dir, 'cached');
  const f = await openFixture(dir);
  try {
    f.harness.resume(); await f.root.waitForIdle(context);
    const submission = await f.root.submit({ type: 'input', content: 'crash test', requestId: 'crash-message' }, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, 'unanswered', JSON.stringify({ settled, reports: f.reports.map(error => error?.message) }));
    assert.equal(settled.reason, 'interrupted');
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.snapshot('2026-10').committedMicros, 10);
    assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 0);
    assert.equal(f.ledger.pendingRequests().length, 0);
  } finally { await f.close(); }
});

test('cached response with a changed provider API is rejected rather than reused', { timeout: 20000 }, async t => {
  const dir = directory(t);
  await crashAt(t, dir, 'cached');
  const f = await openFixture(dir, { api: 'different-provider-api' });
  try {
    f.harness.resume(); await f.root.waitForIdle(context);
    const submission = await f.root.submit({ type: 'input', content: 'crash test', requestId: 'crash-message' }, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, 'unanswered');
    // Under pi-durable 1.5 the interrupted request is never reattempted, so no cached body can be reused at all.
    assert.equal(settled.reason, 'interrupted');
    assert.equal(f.faux.state.callCount, 0);
    assert.equal(f.ledger.pendingRequests().length, 0);
  } finally { await f.close(); }
});

test('deferred requests are explicitly unavailable in this admission slice', async t => {
  const f = await fixture(t, { settings: { stream: { deferred: true } } });
  assert.equal((await run(f)).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.ledger.pendingRequests().length, 0);
});

test('old USD 100 policy cannot silently become the new Mira monthly budget', async t => {
  const f = await fixture(t, { limitMicros: 100_000_000 });
  const settled = await run(f);
  assert.equal(settled.status, 'unanswered');
  assert.equal(settled.detail, 'mira-monthly-limit-exceeds-usd-50');
  assert.equal(f.faux.state.callCount, 0);
});

test('v1 schema migration preserves old work and responses without inventing unknown request scope', t => {
  const filename = join(directory(t), 'legacy.sqlite');
  const legacy = new DatabaseSync(filename);
  legacy.exec(`CREATE TABLE mira_works(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,state TEXT NOT NULL);
    CREATE TABLE mira_requests(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,response TEXT);
    INSERT INTO mira_works VALUES('legacy',3,'active');
    INSERT INTO mira_requests VALUES('old','hash',NULL);
    INSERT INTO mira_requests VALUES('saved','hash','saved-response');
    PRAGMA user_version=1;`);
  legacy.close();
  const migrated = new WorkAuthority(filename);
  try {
    assert.equal(migrated.get('legacy').revision, 3);
    assert.equal(migrated.request('saved', 'hash').response, 'saved-response');
    assert.equal(migrated.request('old', 'hash').response, null);
    assert.throws(() => migrated.recordRequestDecision('old', { outcome: 'not-completed', evidence: 'no known scope' }), /request-scope-unavailable/);
  } finally { migrated.close(); }
});
