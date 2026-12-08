import { BudgetLedger } from '../src/usage/budget.mjs';
import { selectRoute } from '../src/catalog/router.mjs';
import { fixtureTask, fixtureCandidates, fixtureNow } from './fixtures.mjs';

// In-memory demo only: does not change any real monthly ledger or call any provider.
const ledger = new BudgetLedger(':memory:');
try {
  ledger.openPeriod('2026-01', { openingSpentMicros: 0 });
  ledger.openTask('demo-task', { limitMicros: 100_000 });
  const selection = selectRoute({
    task: fixtureTask, candidates: fixtureCandidates, now: fixtureNow, allowSynthetic: true,
    availableMicros: ledger.snapshot('2026-01').availableMicros,
  });
  if (!selection.selected) throw new Error('no eligible mock route');
  const reservation = ledger.reserve({
    id: 'demo-request', period: '2026-01', task: 'demo-task',
    maxCostMicros: selection.selected.reservedMicros,
  });
  if (!reservation.granted) throw new Error(reservation.reason);
  // Mock provider result: known synthetic charge, NOT a coding task verification.
  const settlement = ledger.settle('demo-request', {
    actualCostMicros: 3000, evidence: 'synthetic-receipt-1',
  });
  console.log(JSON.stringify({
    mode: 'OFFLINE_SYNTHETIC_NO_NETWORK_NO_REAL_CHARGES',
    selection, reservation, settlement,
    warning: 'Not connected to Pi requests. No real spending limit is active.',
  }, null, 2));
} finally {
  ledger.close();
}
