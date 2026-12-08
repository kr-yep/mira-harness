// Evidence derives from immutable job tests and host journal, not model self-ratings.
// A bounded empirical failure penalty is NOT a calibrated success probability.
export function outcomeEvidence(store, { now = Date.now() } = {}) {
  const byEndpoint = new Map();
  for (const listed of store.list()) {
    const created = Date.parse(listed.createdAt);
    if (!Number.isFinite(created) || created > now || now - created > 90 * 86400000
        || !['verified', 'stopped'].includes(listed.status)) continue;
    const job = store.get(listed.id);
    if (job.purpose !== 'workspace' || job.manifest.kind === 'document') continue; // generated/literal document checks are not coding-quality evidence
    const history = store.events(listed.id);
    // A changed goal is not another independent success under the original tests.
    // Exclude until outcome attribution supports acceptance-version episodes.
    if (history.some((event) => event.type === 'acceptance-updated')) continue;
    const events = history.filter((e) => e.type === 'dispatch');
    const attempts = events.flatMap((e) => e.attempts ?? []);
    const endpoints = [...new Set(attempts.map((a) => a.endpointId))];
    // Avoid ambiguous attribution, infrastructure/unknown-charge failures and zero-call jobs.
    if (endpoints.length !== 1 || attempts.some((a) => a.status !== 'settled') || !job.verification) continue;
    const inferenceKeys = [...new Set(attempts.map((a) => a.selection?.selected?.inferenceKey ?? 'default'))];
    if (inferenceKeys.length !== 1) continue;
    const identity = `${endpoints[0]}|${inferenceKeys[0]}`;
    const entry = byEndpoint.get(identity) ?? { endpointId: endpoints[0], inferenceKey: inferenceKeys[0], successes: 0, failures: 0, costMicros: 0 };
    entry[job.status === 'verified' ? 'successes' : 'failures']++;
    entry.costMicros += attempts.reduce((sum, a) => sum + a.actualCostMicros, 0);
    byEndpoint.set(identity, entry);
  }
  return [...byEndpoint.values()].map((e) => ({ ...e, scope: 'public-javascript-module-jobs',
    outcomePenaltyBps: 10000 + Math.floor(10000 * e.failures / (e.successes + e.failures + 2)),
    confidence: 'descriptive-small-sample-not-calibrated' }));
}
// Legacy v2 compatibility helper. Production requests use inference-decision.mjs;
// this fixed order is not the current main/worker selection policy.
export function configureWorkspaceInference(candidates) {
  return candidates.map((c) => {
    const effort = c.supportedParameters?.includes('reasoning')
      ? ['low','minimal','medium'].find((s) => c.reasoningOptions?.efforts?.includes(s)) : undefined;
    return { ...c, inference: effort ? { reasoningEffort: effort } : undefined,
      inferenceKey: effort ? `reasoning-${effort}/v1` : 'default',
      warnings: [...(c.warnings ?? []), 'Inference effort may differ from the benchmark configuration.'] };
  });
}
export function applyOutcomes(candidates, evidence) {
  return candidates.map((c) => ({ ...c, outcomePenaltyBps: evidence.find((e) => e.endpointId === c.id
    && (e.inferenceKey ?? 'default') === (c.inferenceKey ?? 'default'))?.outcomePenaltyBps ?? 10000 }));
}
