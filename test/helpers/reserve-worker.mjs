import { BudgetLedger } from '../../src/usage/budget.mjs';

const [path, requestId] = process.argv.slice(2);
const ledger = new BudgetLedger(path, { limitMicros: 100 });
process.once('message', () => {
  try {
    const result = ledger.reserve({ id: requestId, period: '2026-01', task: 'task', maxCostMicros: 60 });
    process.send({ type: 'result', result });
  } finally {
    ledger.close();
    process.disconnect();
  }
});
process.send({ type: 'ready' });
