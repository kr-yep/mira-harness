// Pure JavaScript helper for Mira request usage reporting.
// Read-only reporting helper; never ledger, authorization, or billing authority.

export function summarizeRequestUsage(records) {
  if (!Array.isArray(records)) {
    throw new TypeError('records must be an array');
  }

  if (records.length === 0) {
    return {
      requestCount: 0,
      duplicateCount: 0,
      byProvider: []
    };
  }

  const seenByProvider = new Map();
  const providerSummaries = new Map();
  let duplicateCount = 0;

  for (let i = 0; i < records.length; i++) {
    const record = records[i];

    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TypeError(`Record at index ${i} must be an object`);
    }

    if (record.kind !== 'request') {
      throw new Error(`Record at index ${i} has invalid kind "${record.kind}": only "request" is supported`);
    }

    if (typeof record.provider !== 'string' || record.provider.length === 0) {
      throw new Error(`Record at index ${i} must have a nonempty string provider`);
    }

    if (typeof record.requestId !== 'string' || record.requestId.length === 0) {
      throw new Error(`Record at index ${i} must have a nonempty string requestId`);
    }

    if (typeof record.phase !== 'string' || record.phase.length === 0) {
      throw new Error(`Record at index ${i} must have a nonempty string phase`);
    }

    if (record.status !== 'complete' && record.status !== 'failed' && record.status !== 'unknown') {
      throw new Error(`Record at index ${i} has invalid status "${record.status}"`);
    }

    if (record.elapsedMs !== null && (typeof record.elapsedMs !== 'number' || !Number.isFinite(record.elapsedMs) || record.elapsedMs < 0)) {
      throw new Error(`Record at index ${i} has invalid elapsedMs: must be null or finite nonnegative number`);
    }

    if (!record.receipt || typeof record.receipt !== 'object' || Array.isArray(record.receipt)) {
      throw new Error(`Record at index ${i} must have an object receipt`);
    }

    if (record.receipt.monetaryReceiptAvailable !== false) {
      throw new Error(`Record at index ${i} monetaryReceiptAvailable must be false`);
    }

    if (typeof record.receipt.usageKnown !== 'boolean') {
      throw new Error(`Record at index ${i} usageKnown must be a boolean`);
    }

    const { usageKnown, tokens, estimatedCredits } = record.receipt;

    let normalizedTokens = null;
    if (!usageKnown) {
      if (tokens !== null) {
        throw new Error(`Record at index ${i} tokens must be null when usageKnown is false`);
      }
    } else {
      if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
        throw new Error(`Record at index ${i} tokens must be an object when usageKnown is true`);
      }
      const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
      for (const k of tokenKeys) {
        if (typeof tokens[k] !== 'number' || !Number.isSafeInteger(tokens[k]) || tokens[k] < 0) {
          throw new Error(`Record at index ${i} tokens.${k} must be a safe nonnegative integer`);
        }
      }
      if (tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite !== tokens.totalTokens) {
        throw new Error(`Record at index ${i} component tokens do not sum to totalTokens`);
      }
      if (!Number.isSafeInteger(tokens.totalTokens)) {
        throw new Error(`Record at index ${i} totalTokens is unsafe`);
      }
      normalizedTokens = {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        totalTokens: tokens.totalTokens
      };
    }

    if (estimatedCredits !== null && (typeof estimatedCredits !== 'number' || !Number.isFinite(estimatedCredits) || estimatedCredits < 0)) {
      throw new Error(`Record at index ${i} estimatedCredits must be null or finite nonnegative number`);
    }

    const normalizedElapsedMs = record.elapsedMs === 0 ? 0 : record.elapsedMs;
    const normalizedEstimatedCredits = estimatedCredits === 0 ? 0 : estimatedCredits;

    const normalized = {
      provider: record.provider,
      requestId: record.requestId,
      phase: record.phase,
      status: record.status,
      elapsedMs: normalizedElapsedMs,
      usageKnown,
      tokens: normalizedTokens,
      estimatedCredits: normalizedEstimatedCredits
    };

    let providerMap = seenByProvider.get(record.provider);
    if (!providerMap) {
      providerMap = new Map();
      seenByProvider.set(record.provider, providerMap);
    }

    const existing = providerMap.get(record.requestId);
    if (existing !== undefined) {
      const isExactDuplicate = (
        existing.phase === normalized.phase &&
        existing.status === normalized.status &&
        existing.elapsedMs === normalized.elapsedMs &&
        existing.usageKnown === normalized.usageKnown &&
        existing.estimatedCredits === normalized.estimatedCredits &&
        (
          (existing.tokens === null && normalized.tokens === null) ||
          (
            existing.tokens !== null && normalized.tokens !== null &&
            existing.tokens.input === normalized.tokens.input &&
            existing.tokens.output === normalized.tokens.output &&
            existing.tokens.cacheRead === normalized.tokens.cacheRead &&
            existing.tokens.cacheWrite === normalized.tokens.cacheWrite &&
            existing.tokens.totalTokens === normalized.tokens.totalTokens
          )
        )
      );

      if (isExactDuplicate) {
        duplicateCount += 1;
        continue;
      } else {
        throw new Error(`Conflicting duplicate request for provider "${record.provider}" and requestId "${record.requestId}"`);
      }
    }

    providerMap.set(record.requestId, normalized);

    let summary = providerSummaries.get(record.provider);
    if (!summary) {
      summary = {
        provider: record.provider,
        requestCount: 0,
        statusCounts: {
          complete: 0,
          failed: 0,
          unknown: 0
        },
        phaseCounts: Object.create(null),
        tokens: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0
        },
        knownTokenRequests: 0,
        unknownTokenRequests: 0,
        summedElapsedMs: 0,
        unknownElapsedRequests: 0,
        estimatedCredits: 0,
        knownEstimateRequests: 0,
        unknownEstimateRequests: 0,
        monetaryReceiptAvailable: false
      };
      providerSummaries.set(record.provider, summary);
    }

    summary.requestCount += 1;
    summary.statusCounts[record.status] += 1;
    summary.phaseCounts[record.phase] = (summary.phaseCounts[record.phase] ?? 0) + 1;

    if (normalized.elapsedMs !== null) {
      summary.summedElapsedMs += normalized.elapsedMs;
    } else {
      summary.unknownElapsedRequests += 1;
    }

    if (normalized.usageKnown) {
      summary.knownTokenRequests += 1;
      summary.tokens.input += normalized.tokens.input;
      summary.tokens.output += normalized.tokens.output;
      summary.tokens.cacheRead += normalized.tokens.cacheRead;
      summary.tokens.cacheWrite += normalized.tokens.cacheWrite;
      summary.tokens.totalTokens += normalized.tokens.totalTokens;
    } else {
      summary.unknownTokenRequests += 1;
    }

    if (normalized.estimatedCredits !== null) {
      summary.knownEstimateRequests += 1;
      summary.estimatedCredits += normalized.estimatedCredits;
    } else {
      summary.unknownEstimateRequests += 1;
    }
  }

  let totalRequestCount = 0;
  for (const summary of providerSummaries.values()) {
    totalRequestCount += summary.requestCount;

    if (!Number.isSafeInteger(summary.requestCount) || summary.requestCount < 0) {
      throw new RangeError(`Aggregate overflow for requestCount in provider "${summary.provider}"`);
    }

    if (!Number.isSafeInteger(summary.statusCounts.complete) ||
        !Number.isSafeInteger(summary.statusCounts.failed) ||
        !Number.isSafeInteger(summary.statusCounts.unknown)) {
      throw new RangeError(`Aggregate overflow in statusCounts for provider "${summary.provider}"`);
    }

    for (const phase of Reflect.ownKeys(summary.phaseCounts)) {
      const count = summary.phaseCounts[phase];
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new RangeError(`Aggregate overflow in phaseCounts for provider "${summary.provider}"`);
      }
    }

    if (!Number.isSafeInteger(summary.knownTokenRequests) ||
        !Number.isSafeInteger(summary.unknownTokenRequests)) {
      throw new RangeError(`Aggregate overflow in token request counts for provider "${summary.provider}"`);
    }

    const { tokens } = summary;
    if (!Number.isSafeInteger(tokens.input) ||
        !Number.isSafeInteger(tokens.output) ||
        !Number.isSafeInteger(tokens.cacheRead) ||
        !Number.isSafeInteger(tokens.cacheWrite) ||
        !Number.isSafeInteger(tokens.totalTokens)) {
      throw new RangeError(`Aggregate overflow in tokens for provider "${summary.provider}"`);
    }

    if (!Number.isFinite(summary.summedElapsedMs) || summary.summedElapsedMs < 0) {
      throw new RangeError(`Aggregate nonfinite or negative summedElapsedMs for provider "${summary.provider}"`);
    }

    if (!Number.isSafeInteger(summary.unknownElapsedRequests)) {
      throw new RangeError(`Aggregate overflow in unknownElapsedRequests for provider "${summary.provider}"`);
    }

    if (!Number.isFinite(summary.estimatedCredits) || summary.estimatedCredits < 0) {
      throw new RangeError(`Aggregate nonfinite or negative estimatedCredits for provider "${summary.provider}"`);
    }

    if (!Number.isSafeInteger(summary.knownEstimateRequests) ||
        !Number.isSafeInteger(summary.unknownEstimateRequests)) {
      throw new RangeError(`Aggregate overflow in estimate request counts for provider "${summary.provider}"`);
    }
  }

  if (!Number.isSafeInteger(totalRequestCount) || !Number.isSafeInteger(duplicateCount)) {
    throw new RangeError('Aggregate overflow in total requestCount or duplicateCount');
  }

  const byProvider = Array.from(providerSummaries.values()).sort((a, b) => {
    if (a.provider < b.provider) return -1;
    if (a.provider > b.provider) return 1;
    return 0;
  });

  return {
    requestCount: totalRequestCount,
    duplicateCount,
    byProvider
  };
}
