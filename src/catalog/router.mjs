import { amount, sumAmounts, tokenCost } from '../usage/money.mjs';

function fresh(date, now, maxAgeMs) {
  const time = Date.parse(date);
  return Number.isFinite(time) && time <= now && now - time <= maxAgeMs;
}

// Pure offline selection; no network, credentials, LLM classification or benchmark scraping.
// Scores are comparable task-specific estimates, NOT calibrated success probabilities.
export function selectRoute({ task, candidates, availableMicros, now = Date.now(), allowSynthetic = false }) {
  amount(availableMicros);
  amount(task.inputTokenUpperBound);
  amount(task.maxOutputTokens); // must include chargeable reasoning tokens
  amount(task.maxRequestMicros);
  if (!task.type || !task.dataClass || !Array.isArray(task.allowedEndpointIds)
      || !Array.isArray(task.requiredCapabilities)
      || !Number.isFinite(task.minQuality) || task.minQuality < 0 || task.minQuality > 100
      || !Number.isFinite(now)) throw new TypeError('invalid task policy');
  const totalTokens = sumAmounts(task.inputTokenUpperBound, task.maxOutputTokens);
  const decisions = [];
  const eligible = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (typeof candidate.id !== 'string' || seen.has(candidate.id)) throw new TypeError('invalid/duplicate endpoint id');
    seen.add(candidate.id);
    const reject = (reason) => decisions.push({ endpointId: candidate.id, eligible: false, reason });
    if (candidate.synthetic && !allowSynthetic) { reject('synthetic-data'); continue; }
    // The connected execution family is public-only. Catalog labels (even an
    // "OpenAI" model or a claimed private dataClass) are not an official-service
    // delivery capability. Private routing needs a bound, verified adapter first.
    if (task.dataClass !== 'public' || !task.allowedEndpointIds.includes(candidate.id)
        || !candidate.dataClasses?.includes(task.dataClass)) { reject('privacy-policy'); continue; }
    if (task.lockedEndpointId && candidate.id !== task.lockedEndpointId) { reject('active-session-route-lock'); continue; }
    if (candidate.available !== true) { reject('availability-unknown-or-unavailable'); continue; }
    if (!candidate.modelId || !candidate.upstream || !candidate.gateway) { reject('endpoint-identity'); continue; }
    if (!Number.isSafeInteger(candidate.contextWindow) || candidate.contextWindow < totalTokens
        || !Number.isSafeInteger(candidate.maxOutputTokens) || candidate.maxOutputTokens < task.maxOutputTokens
        || (candidate.maxInputTokens !== undefined && (!Number.isSafeInteger(candidate.maxInputTokens)
          || candidate.maxInputTokens < task.inputTokenUpperBound))
        || !task.requiredCapabilities.every((cap) => candidate.capabilities?.includes(cap))) {
      reject('capability'); continue;
    }
    const q = candidate.quality;
    if (!q || q.modelId !== candidate.modelId || q.taskType !== task.type
        || !q.source || !fresh(q.observedAt, now, 90 * 86400_000)
        || !Number.isFinite(q.score) || q.score < task.minQuality || q.score > 100) {
      reject('quality-evidence'); continue;
    }
    const price = candidate.pricing;
    if (!price || price.kind !== 'flat-token' || !price.source
        || !fresh(price.observedAt, now, 7 * 86400_000)) {
      reject('price-unknown-or-stale'); continue;
    }
    let reservedMicros;
    try {
      // Live smoke may reserve the endpoint's entire advertised input capacity instead
      // of pretending UTF-8 length is an exact native-token upper bound.
      const inputTokens = task.reserveFullInputCapacity === true
        ? Math.min(candidate.contextWindow, candidate.maxInputTokens ?? candidate.contextWindow)
        : task.inputTokenUpperBound;
      const base = sumAmounts(
        tokenCost(inputTokens, price.inputMicrosPerMillion),
        tokenCost(task.maxOutputTokens, price.outputMicrosPerMillion),
        price.requestFeeMicros,
      );
      // Example policy: 10% headroom, rounded upward. Not a billing guarantee.
      reservedMicros = sumAmounts(base, Math.ceil(base / 10));
    } catch {
      reject('invalid-price'); continue;
    }
    if (reservedMicros > availableMicros || reservedMicros > task.maxRequestMicros) {
      reject('budget'); continue;
    }
    const decision = {
      endpointId: candidate.id, eligible: true, reservedMicros,
      rankingMicros: task.useOutcomePenalty === true ? Math.ceil(reservedMicros * (
        Number.isInteger(candidate.outcomePenaltyBps) && candidate.outcomePenaltyBps >= 10000
          && candidate.outcomePenaltyBps <= 20000 ? candidate.outcomePenaltyBps : 10000) / 10000) : reservedMicros,
      qualityScore: q.score, qualitySource: q.source, qualityObservedAt: q.observedAt,
      inferenceKey: candidate.inferenceKey ?? 'default',
      ...(candidate.inferenceDecision ? { inferenceDecision: candidate.inferenceDecision } : {}),
      priceSource: price.source, synthetic: candidate.synthetic === true,
      attribution: q.attribution,
      evidenceScope: q.evidenceScope,
      qualityEvaluatedAt: q.evaluatedAt,
      warnings: candidate.warnings,
    };
    decisions.push(decision);
    eligible.push(decision);
  }
  const qualityFirst = task.selectionMode === 'quality-first';
  eligible.sort((a, b) => (qualityFirst ? b.qualityScore - a.qualityScore : 0)
    || a.rankingMicros - b.rankingMicros || b.qualityScore - a.qualityScore || (a.endpointId < b.endpointId ? -1 : 1));
  return {
    policyVersion: qualityFirst ? 'model-prior-first-config-evidence/v3'
      : task.selectionMode === 'workload-efficient' ? 'simple-workload-quality-floor-cost/v3'
      : task.useOutcomePenalty === true ? 'quality-floor-cost-observed-failure/v2' : 'quality-floor-then-cost/v1',
    selected: eligible[0] ?? null,
    reason: eligible.length ? (qualityFirst ? 'highest-eligible-model-prior-not-task-success-proof'
      : task.selectionMode === 'workload-efficient' ? 'bounded-cost-for-explicit-simple-worker' : 'lowest-bounded-cost-above-quality-floor') : 'no-eligible-endpoint',
    decisions,
  };
}
