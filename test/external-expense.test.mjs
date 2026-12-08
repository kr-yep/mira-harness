import test from 'node:test';
import assert from 'node:assert/strict';
import { BudgetLedger } from '../src/usage/budget.mjs';

test('owner-recorded external spending reduces the same month, without charging an API or resetting tasks', () => {
  const ledger = new BudgetLedger(':memory:');
  try {
    ledger.openPeriod('2026-09', { openingSpentMicros: 0 }); ledger.openTask('t', { limitMicros: 1000000 });
    const expense = { id: 'invoice-1', period: '2026-09', costMicros: 99500000, evidence: 'owner-reference-not-provider-verified' };
    assert.equal(ledger.recordExternalExpense(expense).availableMicros, 500000);
    assert.equal(ledger.recordExternalExpense(expense).duplicate, true);
    assert.equal(ledger.snapshot('2026-09').externalSpentMicros, 99500000);
    assert.equal(ledger.reserve({ id: 'r', period: '2026-09', task: 't', maxCostMicros: 600000 }).granted, false);
    assert.throws(() => ledger.recordExternalExpense({ ...expense, costMicros: 0 }), /expense-conflict/);
    assert.throws(() => ledger.recordExternalExpense({ ...expense, id: 'negative', costMicros: -1 }));
  } finally { ledger.close(); }
});

test('external overrun is recorded rather than clamped or hidden', () => {
  const ledger = new BudgetLedger(':memory:');
  try {
    ledger.openPeriod('2026-09', { openingSpentMicros: 0 }); ledger.openTask('t', { limitMicros: 1000000 });
    const result = ledger.recordExternalExpense({ id: 'overrun', period: '2026-09', costMicros: 101000000, evidence: 'owner' });
    assert.equal(result.overrunMicros, 1000000); assert.equal(result.availableMicros, 0);
    assert.equal(ledger.reserve({ id: 'r', period: '2026-09', task: 't', maxCostMicros: 1 }).granted, false);
  } finally { ledger.close(); }
});
