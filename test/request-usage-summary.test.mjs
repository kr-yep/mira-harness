import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRequestUsage } from '../src/usage/request-usage-summary.mjs';

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Reflect.ownKeys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

test('G01: empty records returns zero counts and empty byProvider', () => {
  const result = summarizeRequestUsage([]);
  assert.deepStrictEqual(result, {
    requestCount: 0,
    duplicateCount: 0,
    byProvider: []
  });
});

test('G01: mixed providers aggregated and sorted lexicographically', () => {
  const records = [
    {
      kind: 'request',
      provider: 'openai-codex',
      requestId: 'r1',
      phase: 'worker',
      status: 'complete',
      elapsedMs: 120,
      receipt: {
        tokens: { input: 10, output: 20, cacheRead: 5, cacheWrite: 0, totalTokens: 35 },
        usageKnown: true,
        estimatedCredits: 0.15,
        monetaryReceiptAvailable: false
      }
    },
    {
      kind: 'request',
      provider: 'anthropic-claude',
      requestId: 'r2',
      phase: 'review',
      status: 'complete',
      elapsedMs: 80,
      receipt: {
        tokens: { input: 15, output: 25, cacheRead: 0, cacheWrite: 10, totalTokens: 50 },
        usageKnown: true,
        estimatedCredits: 0.2,
        monetaryReceiptAvailable: false
      }
    },
    {
      kind: 'request',
      provider: 'google-gemini',
      requestId: 'r3',
      phase: 'worker',
      status: 'complete',
      elapsedMs: 50,
      receipt: {
        tokens: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
        usageKnown: true,
        estimatedCredits: 0.05,
        monetaryReceiptAvailable: false
      }
    }
  ];

  const result = summarizeRequestUsage(records);
  assert.strictEqual(result.requestCount, 3);
  assert.strictEqual(result.duplicateCount, 0);
  assert.strictEqual(result.byProvider.length, 3);

  // Check lexicographical ordering
  assert.strictEqual(result.byProvider[0].provider, 'anthropic-claude');
  assert.strictEqual(result.byProvider[1].provider, 'google-gemini');
  assert.strictEqual(result.byProvider[2].provider, 'openai-codex');

  // Verify anthropic-claude
  const ac = result.byProvider[0];
  assert.strictEqual(ac.requestCount, 1);
  assert.strictEqual(ac.statusCounts.complete, 1);
  assert.strictEqual(ac.phaseCounts.review, 1);
  assert.strictEqual(ac.summedElapsedMs, 80);
  assert.strictEqual(ac.tokens.totalTokens, 50);
  assert.strictEqual(ac.tokens.cacheWrite, 10);
  assert.strictEqual(ac.estimatedCredits, 0.2);
});

test('G01: unknowns preserved alongside zero totals without assuming free usage', () => {
  const records = [
    {
      kind: 'request',
      provider: 'provider-unknown',
      requestId: 'u1',
      phase: 'worker',
      status: 'unknown',
      elapsedMs: null,
      receipt: {
        tokens: null,
        usageKnown: false,
        estimatedCredits: null,
        monetaryReceiptAvailable: false
      }
    }
  ];

  const result = summarizeRequestUsage(records);
  assert.strictEqual(result.requestCount, 1);
  assert.strictEqual(result.duplicateCount, 0);
  const p = result.byProvider[0];
  assert.strictEqual(p.provider, 'provider-unknown');
  assert.strictEqual(p.requestCount, 1);
  assert.strictEqual(p.statusCounts.complete, 0);
  assert.strictEqual(p.statusCounts.failed, 0);
  assert.strictEqual(p.statusCounts.unknown, 1);
  assert.strictEqual(p.phaseCounts.worker, 1);
  assert.strictEqual(p.knownTokenRequests, 0);
  assert.strictEqual(p.unknownTokenRequests, 1);
  assert.deepStrictEqual(p.tokens, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
  assert.strictEqual(p.summedElapsedMs, 0);
  assert.strictEqual(p.unknownElapsedRequests, 1);
  assert.strictEqual(p.estimatedCredits, 0);
  assert.strictEqual(p.knownEstimateRequests, 0);
  assert.strictEqual(p.unknownEstimateRequests, 1);
  assert.strictEqual(p.monetaryReceiptAvailable, false);
});

test('G01: failed paid request still counts and consumes tokens', () => {
  const records = [
    {
      kind: 'request',
      provider: 'openai-codex',
      requestId: 'f1',
      phase: 'worker',
      status: 'failed',
      elapsedMs: 250,
      receipt: {
        tokens: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180 },
        usageKnown: true,
        estimatedCredits: 0.05,
        monetaryReceiptAvailable: false
      }
    }
  ];

  const result = summarizeRequestUsage(records);
  assert.strictEqual(result.requestCount, 1);
  assert.strictEqual(result.duplicateCount, 0);
  const p = result.byProvider[0];
  assert.strictEqual(p.statusCounts.failed, 1);
  assert.strictEqual(p.statusCounts.complete, 0);
  assert.strictEqual(p.knownTokenRequests, 1);
  assert.strictEqual(p.tokens.totalTokens, 180);
  assert.strictEqual(p.tokens.cacheRead, 20);
  assert.strictEqual(p.tokens.cacheWrite, 10);
  assert.strictEqual(p.summedElapsedMs, 250);
  assert.strictEqual(p.estimatedCredits, 0.05);
});

test('G01: duplicate field-order independence counted once', () => {
  const r1 = {
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 100,
    receipt: {
      tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30 },
      usageKnown: true,
      estimatedCredits: 0.1,
      monetaryReceiptAvailable: false
    }
  };

  // Same record with different property order and extra ignored field
  const r2 = {
    status: 'complete',
    elapsedMs: 100,
    requestId: 'r1',
    provider: 'p1',
    phase: 'worker',
    extraField: 'should be ignored',
    receipt: {
      monetaryReceiptAvailable: false,
      estimatedCredits: 0.1,
      usageKnown: true,
      extraReceiptField: 42,
      tokens: { totalTokens: 30, output: 20, cacheWrite: 0, cacheRead: 0, input: 10 }
    },
    kind: 'request'
  };

  const result = summarizeRequestUsage([r1, r2, r1]);
  assert.strictEqual(result.requestCount, 1);
  assert.strictEqual(result.duplicateCount, 2);
  const p = result.byProvider[0];
  assert.strictEqual(p.requestCount, 1);
  assert.strictEqual(p.tokens.totalTokens, 30);
  assert.strictEqual(p.summedElapsedMs, 100);
});

test('G01: conflict rejection for conflicting duplicates of provider+requestId', () => {
  const base = {
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 100,
    receipt: {
      tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 },
      usageKnown: true,
      estimatedCredits: 0.1,
      monetaryReceiptAvailable: false
    }
  };

  // Conflict in phase
  assert.throws(() => {
    summarizeRequestUsage([base, { ...base, phase: 'review' }]);
  }, /Conflicting duplicate request/);

  // Conflict in status
  assert.throws(() => {
    summarizeRequestUsage([base, { ...base, status: 'failed' }]);
  }, /Conflicting duplicate request/);

  // Conflict in elapsedMs
  assert.throws(() => {
    summarizeRequestUsage([base, { ...base, elapsedMs: 200 }]);
  }, /Conflicting duplicate request/);

  // Conflict in tokens
  assert.throws(() => {
    summarizeRequestUsage([base, {
      ...base,
      receipt: {
        ...base.receipt,
        tokens: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 }
      }
    }]);
  }, /Conflicting duplicate request/);

  // Conflict in usageKnown / tokens nullability
  assert.throws(() => {
    summarizeRequestUsage([base, {
      ...base,
      receipt: {
        tokens: null,
        usageKnown: false,
        estimatedCredits: 0.1,
        monetaryReceiptAvailable: false
      }
    }]);
  }, /Conflicting duplicate request/);

  // Conflict in estimatedCredits
  assert.throws(() => {
    summarizeRequestUsage([base, {
      ...base,
      receipt: {
        ...base.receipt,
        estimatedCredits: 0.5
      }
    }]);
  }, /Conflicting duplicate request/);
});

test('G01: cache accounting tracks cacheRead and cacheWrite accurately', () => {
  const records = [
    {
      kind: 'request',
      provider: 'p1',
      requestId: 'c1',
      phase: 'worker',
      status: 'complete',
      elapsedMs: 10,
      receipt: {
        tokens: { input: 100, output: 50, cacheRead: 500, cacheWrite: 200, totalTokens: 850 },
        usageKnown: true,
        estimatedCredits: null,
        monetaryReceiptAvailable: false
      }
    },
    {
      kind: 'request',
      provider: 'p1',
      requestId: 'c2',
      phase: 'worker',
      status: 'complete',
      elapsedMs: 20,
      receipt: {
        tokens: { input: 20, output: 30, cacheRead: 1000, cacheWrite: 0, totalTokens: 1050 },
        usageKnown: true,
        estimatedCredits: null,
        monetaryReceiptAvailable: false
      }
    }
  ];

  const result = summarizeRequestUsage(records);
  const p = result.byProvider[0];
  assert.strictEqual(p.tokens.input, 120);
  assert.strictEqual(p.tokens.output, 80);
  assert.strictEqual(p.tokens.cacheRead, 1500);
  assert.strictEqual(p.tokens.cacheWrite, 200);
  assert.strictEqual(p.tokens.totalTokens, 1900);
  assert.strictEqual(p.tokens.input + p.tokens.output + p.tokens.cacheRead + p.tokens.cacheWrite, p.tokens.totalTokens);
});

test('G01: bad numbers, overflow, and cumulative rejection', () => {
  // Non-array input
  assert.throws(() => summarizeRequestUsage(null), TypeError);
  assert.throws(() => summarizeRequestUsage('invalid'), TypeError);
  assert.throws(() => summarizeRequestUsage({}), TypeError);

  // Non-object record
  assert.throws(() => summarizeRequestUsage([null]), TypeError);
  assert.throws(() => summarizeRequestUsage(['bad']), TypeError);

  // kind !== 'request' (cumulative rejection)
  assert.throws(() => summarizeRequestUsage([{
    kind: 'cumulative',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /only "request" is supported/);

  // Invalid status
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'in-progress',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /invalid status/);

  // monetaryReceiptAvailable must be false
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: true }
  }]), /monetaryReceiptAvailable must be false/);

  // usageKnown=true with tokens=null
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: true, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /tokens must be an object/);

  // usageKnown=false with tokens!=null
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: {
      tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
      usageKnown: false,
      estimatedCredits: null,
      monetaryReceiptAvailable: false
    }
  }]), /tokens must be null/);

  // Negative token value
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: {
      tokens: { input: -1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      usageKnown: true,
      estimatedCredits: null,
      monetaryReceiptAvailable: false
    }
  }]), /safe nonnegative integer/);

  // Fractional token value
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: {
      tokens: { input: 1.5, output: 1.5, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
      usageKnown: true,
      estimatedCredits: null,
      monetaryReceiptAvailable: false
    }
  }]), /safe nonnegative integer/);

  // Mismatched token sum
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: {
      tokens: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 99 },
      usageKnown: true,
      estimatedCredits: null,
      monetaryReceiptAvailable: false
    }
  }]), /component tokens do not sum to totalTokens/);

  // Negative elapsedMs
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: -5,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /invalid elapsedMs/);

  // Non-finite elapsedMs
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: Infinity,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /invalid elapsedMs/);

  // Negative estimatedCredits
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: -0.1, monetaryReceiptAvailable: false }
  }]), /estimatedCredits must be null or finite nonnegative number/);

  // Empty string provider/requestId/phase
  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: '',
    requestId: 'r1',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /nonempty string provider/);

  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: '',
    phase: 'worker',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /nonempty string requestId/);

  assert.throws(() => summarizeRequestUsage([{
    kind: 'request',
    provider: 'p1',
    requestId: 'r1',
    phase: '',
    status: 'complete',
    elapsedMs: 10,
    receipt: { tokens: null, usageKnown: false, estimatedCredits: null, monetaryReceiptAvailable: false }
  }]), /nonempty string phase/);
});

test('G01: prototype-safe for special keys (__proto__, toString, constructor)', () => {
  const records = [
    {
      kind: 'request',
      provider: '__proto__',
      requestId: 'r1',
      phase: '__proto__',
      status: 'complete',
      elapsedMs: 10,
      receipt: {
        tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
        usageKnown: true,
        estimatedCredits: null,
        monetaryReceiptAvailable: false
      }
    },
    {
      kind: 'request',
      provider: 'toString',
      requestId: 'r2',
      phase: 'toString',
      status: 'complete',
      elapsedMs: 20,
      receipt: {
        tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 4 },
        usageKnown: true,
        estimatedCredits: null,
        monetaryReceiptAvailable: false
      }
    }
  ];

  // Verify Object.prototype has not been polluted before
  assert.strictEqual(Object.prototype.worker, undefined);

  const result = summarizeRequestUsage(records);

  // Verify Object.prototype is still clean
  assert.strictEqual(Object.prototype.worker, undefined);

  assert.strictEqual(result.requestCount, 2);
  const protoProvider = result.byProvider.find(p => p.provider === '__proto__');
  assert.ok(protoProvider);
  assert.strictEqual(Object.getPrototypeOf(protoProvider.phaseCounts), null);
  assert.strictEqual(protoProvider.phaseCounts['__proto__'], 1);

  const toStringProvider = result.byProvider.find(p => p.provider === 'toString');
  assert.ok(toStringProvider);
  assert.strictEqual(Object.getPrototypeOf(toStringProvider.phaseCounts), null);
  assert.strictEqual(toStringProvider.phaseCounts['toString'], 1);
});

test('G01: no mutation of input objects', () => {
  const records = deepFreeze([
    {
      kind: 'request',
      provider: 'p1',
      requestId: 'r1',
      phase: 'worker',
      status: 'complete',
      elapsedMs: 100,
      receipt: {
        tokens: { input: 10, output: 20, cacheRead: 5, cacheWrite: 5, totalTokens: 40 },
        usageKnown: true,
        estimatedCredits: 0.1,
        monetaryReceiptAvailable: false
      }
    }
  ]);

  const result = summarizeRequestUsage(records);
  assert.strictEqual(result.requestCount, 1);
  assert.strictEqual(result.byProvider[0].tokens.totalTokens, 40);
});
