import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fork } from 'node:child_process';
import { BudgetLedger } from '../src/usage/budget.mjs';
import { MONTHLY_LIMIT } from '../src/usage/money.mjs';

function setup(t, path = ':memory:') {
  const ledger = new BudgetLedger(path, { limitMicros: 100 });
  t.after(() => ledger.close());
  ledger.openPeriod('2026-01', { openingSpentMicros: 0 });
  ledger.openTask('task', { limitMicros: 100 });
  return ledger;
}
const request = (id, maxCostMicros, extras = {}) => ({
  id, period: '2026-01', task: 'task', maxCostMicros, ...extras,
});
const receipt = (actualCostMicros) => ({ actualCostMicros, evidence: 'synthetic-receipt' });

test('defaults to USD 100; no policy may exceed it', () => {
  const ledger = new BudgetLedger(':memory:');
  try {
    assert.equal(ledger.openPeriod('2026-01', { openingSpentMicros: 0 }).limitMicros, MONTHLY_LIMIT);
  } finally { ledger.close(); }
  assert.throws(() => new BudgetLedger(':memory:', { limitMicros: MONTHLY_LIMIT + 1 }));
});

test('requires explicit opening spend and validates month', () => {
  const ledger = new BudgetLedger(':memory:');
  try {
    assert.throws(() => ledger.openPeriod('2026-01'), /openingSpentMicros/);
    assert.throws(() => ledger.openPeriod('2026-13', { openingSpentMicros: 0 }), /YYYY-MM/);
    assert.equal(ledger.openPeriod('2026-01', { openingSpentMicros: MONTHLY_LIMIT }).availableMicros, 0);
    assert.throws(() => ledger.openPeriod('2026-01', { openingSpentMicros: 0 }), /differs/);
  } finally { ledger.close(); }
});

test('pre-reservation stops overspend and exact exhaustion is allowed', (t) => {
  const ledger = setup(t);
  assert.equal(ledger.reserve(request('a', 60)).granted, true);
  assert.equal(ledger.reserve(request('b', 41)).reason, 'monthly-budget');
  assert.equal(ledger.reserve(request('c', 40)).granted, true);
  assert.equal(ledger.snapshot('2026-01').availableMicros, 0);
});

test('retries and model switches share the same task budget', (t) => {
  const ledger = setup(t);
  ledger.openTask('small', { limitMicros: 50 });
  assert.equal(ledger.reserve(request('first-model', 40, { task: 'small' })).granted, true);
  assert.equal(ledger.reserve(request('fallback-model', 20, { task: 'small' })).reason, 'task-budget');
  assert.throws(() => ledger.openTask('small', { limitMicros: 100 }), /differs/);
});

test('request ID replay does not authorize another call; conflicting IDs fail', (t) => {
  const ledger = setup(t);
  ledger.reserve(request('a', 60));
  assert.equal(ledger.reserve(request('a', 60)).reason, 'duplicate-request');
  assert.throws(() => ledger.reserve(request('a', 61)), /conflict/);
  assert.equal(ledger.snapshot('2026-01').pendingMicros, 60);
});

test('settlement is idempotent, releases unused hold and rejects conflicting charges', (t) => {
  const ledger = setup(t);
  ledger.reserve(request('a', 60));
  assert.equal(ledger.settle('a', receipt(20)).availableMicros, 80);
  assert.equal(ledger.settle('a', receipt(20)).duplicate, true);
  assert.throws(() => ledger.settle('a', receipt(19)), /conflict/);
  assert.equal(ledger.snapshot('2026-01').committedMicros, 20);
  assert.equal(ledger.reserve(request('a', 60)).granted, false);
});

test('unknown usage keeps hold; only evidence-backed zero settlement releases it', (t) => {
  const ledger = setup(t);
  ledger.reserve(request('timeout', 60));
  assert.throws(() => ledger.settle('timeout', { actualCostMicros: 0 }), /identifier/);
  assert.equal(ledger.snapshot('2026-01').pendingMicros, 60);
  assert.equal(ledger.settle('timeout', receipt(0)).availableMicros, 100);
});

test('real overruns are recorded and block subsequent requests', (t) => {
  const ledger = setup(t);
  ledger.reserve(request('a', 60));
  const result = ledger.settle('a', receipt(110));
  assert.equal(result.estimateExceeded, true);
  assert.equal(result.overrunMicros, 10);
  assert.equal(ledger.reserve(request('b', 1)).reason, 'monthly-budget');
});

test('unresolved previous-month requests still hold funds after rollover', (t) => {
  const ledger = setup(t);
  ledger.reserve(request('a', 60));
  ledger.openPeriod('2026-02', { openingSpentMicros: 0 });
  assert.equal(ledger.snapshot('2026-02').availableMicros, 40);
  assert.equal(ledger.reserve(request('b', 50, { period: '2026-02' })).reason, 'monthly-budget');
  ledger.settle('a', receipt(20));
  assert.equal(ledger.snapshot('2026-01').committedMicros, 20);
  assert.equal(ledger.snapshot('2026-02').availableMicros, 100);
});

test('reopening file preserves pending requests and immutable budget policy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-ledger-'));
  const path = join(dir, 'budget.sqlite');
  let ledger;
  try {
    ledger = new BudgetLedger(path, { limitMicros: 100 });
    ledger.openPeriod('2026-01', { openingSpentMicros: 0 });
    ledger.openTask('task', { limitMicros: 100 });
    ledger.reserve(request('a', 60));
    ledger.close(); ledger = undefined;
    assert.throws(() => new BudgetLedger(path, { limitMicros: 101 }), /differs/);
    ledger = new BudgetLedger(path, { limitMicros: 100 });
    assert.equal(ledger.snapshot('2026-01').availableMicros, 40);
    assert.equal(ledger.reserve(request('a', 60)).granted, false);
  } finally {
    ledger?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two independent processes cannot reserve more than the shared monthly cap', { timeout: 20000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-concurrent-'));
  const path = join(dir, 'budget.sqlite');
  const workers = [];
  try {
    const ledger = new BudgetLedger(path, { limitMicros: 100 });
    ledger.openPeriod('2026-01', { openingSpentMicros: 0 });
    ledger.openTask('task', { limitMicros: 100 });
    ledger.close();
    const launches = ['worker-a', 'worker-b'].map((id) => {
      const child = fork(new URL('./helpers/reserve-worker.mjs', import.meta.url), [path, id], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      workers.push(child);
      let resolveReady, resolveDone, rejectReady, rejectDone;
      const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      let result;
      child.on('message', (message) => {
        if (message.type === 'ready') resolveReady();
        if (message.type === 'result') result = message.result;
      });
      child.on('error', (error) => { rejectReady(error); rejectDone(error); });
      child.on('exit', (code) => {
        if (code === 0 && result) resolveDone(result);
        else {
          const error = new Error(`worker failed: ${code}`);
          rejectReady(error); rejectDone(error);
        }
      });
      // Attach handlers immediately so startup errors never become unhandled rejections.
      ready.catch(() => {}); done.catch(() => {});
      return { child, ready, done };
    });
    await Promise.all(launches.map((w) => w.ready));
    launches.forEach((w) => w.child.send('reserve'));
    const results = await Promise.all(launches.map((w) => w.done));
    assert.equal(results.filter((r) => r.granted).length, 1);
    assert.equal(results.filter((r) => r.reason === 'monthly-budget').length, 1);
    const check = new BudgetLedger(path, { limitMicros: 100 });
    try { assert.equal(check.snapshot('2026-01').pendingMicros, 60); }
    finally { check.close(); }
  } finally {
    for (const child of workers) {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => { child.once('exit', resolve); child.kill(); });
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
