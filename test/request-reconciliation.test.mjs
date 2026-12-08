import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { RequestReconciliation } from '../src/runtime/usage/request-reconciliation.ts';
import { openFixture, context } from './fixtures/durable-runtime.mjs';

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'mira-reconcile-'));
  const f = await openFixture(directory);
  t.after(async () => {
    await f.close();
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'mira-reconcile-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const reconciliation = new RequestReconciliation(f.authority, f.ledger);
  return { ...f, directory, reconciliation };
}
function unknown(f) {
  assert.equal(f.ledger.reserve({ id: 'lost', period: '2026-10', task: 'work', maxCostMicros: 60 }).granted, true);
  f.authority.recordIntent('lost', 'original-fingerprint', { workId: 'work', revision: 1 });
}
async function run(f, requestId) {
  return (await f.root.submit({ type: 'input', content: 'continue with reviewed evidence', requestId }, context)).wait(context);
}

for (const first of ['outcome', 'charge']) test(`reconciliation requires both independent facts (${first} first), then admits a new request`, async t => {
  const f = await fixture(t); unknown(f);
  const outcome = () => f.reconciliation.recordOutcome('lost', { outcome: 'not-completed', evidence: 'synthetic provider status: no result' });
  const charge = () => f.reconciliation.recordVerifiedCharge('lost', { actualCostMicros: 10, evidence: 'synthetic bill: lost' });
  if (first === 'outcome') outcome(); else charge();
  assert.equal((await run(f, 'blocked')).status, 'unanswered');
  assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, first === 'outcome' ? 60 : 0);
  if (first === 'outcome') charge(); else outcome();
  assert.equal((await run(f, 'new-attempt')).status, 'done');
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(f.ledger.taskRequests('work').length, 2);
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 20);
  // Reconciliation does not fabricate a model result or permission to send the old ID again.
  assert.equal(f.authority.request('lost', 'original-fingerprint').response, null);
  assert.equal(f.ledger.reserve({ id: 'lost', period: '2026-10', task: 'work', maxCostMicros: 60 }).granted, false);
});

test('completed outcome does not invent a receipt and decisions survive reopen without being rewritten', async t => {
  const f = await fixture(t); unknown(f);
  const decision = { outcome: 'completed', evidence: 'synthetic saved output reference' };
  f.reconciliation.recordOutcome('lost', decision);
  f.reconciliation.recordOutcome('lost', decision);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
  const reopened = new WorkAuthority(join(f.directory, 'work.sqlite'));
  try {
    assert.deepEqual({ ...reopened.requestDecision('lost') }, decision);
    assert.throws(() => reopened.recordRequestDecision('lost', { ...decision, outcome: 'not-completed' }), /reconciliation-conflict/);
  } finally { reopened.close(); }
});

test('verified charges are idempotent and retain conflicts; cancellation does not erase accounting', async t => {
  const f = await fixture(t); unknown(f); f.authority.cancel('work', 1);
  const receipt = { actualCostMicros: 10, evidence: 'synthetic bill: lost' };
  f.reconciliation.recordVerifiedCharge('lost', receipt);
  f.reconciliation.recordVerifiedCharge('lost', receipt);
  assert.equal(f.ledger.snapshot('2026-10').committedMicros, 10);
  assert.throws(() => f.reconciliation.recordVerifiedCharge('lost', { ...receipt, actualCostMicros: 0 }), /settlement conflict/);
  assert.equal(f.authority.get('work').state, 'cancelled');
});

test('scope mismatch cannot settle a request belonging to another work', async t => {
  const f = await fixture(t);
  f.authority.create('other');
  f.ledger.reserve({ id: 'mismatch', period: '2026-10', task: 'work', maxCostMicros: 60 });
  f.authority.recordIntent('mismatch', 'fingerprint', { workId: 'other', revision: 1 });
  assert.throws(() => f.reconciliation.recordVerifiedCharge('mismatch', { actualCostMicros: 0, evidence: 'synthetic' }), /request-ledger-mismatch/);
  assert.equal(f.ledger.snapshot('2026-10').pendingMicros, 60);
});

test('v1 schema migration preserves old work and responses without inventing unknown request scope', async t => {
  const f = await fixture(t);
  const filename = join(f.directory, 'legacy.sqlite');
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
