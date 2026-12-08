import { chooseAaEffortPrior } from './aa-effort-prior.mjs';

// Model evidence, configuration evidence and workload heuristics are distinct.
// This module performs no I/O, auth, paid classification or permission mutation.
const levels = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const phases = ['intake', 'main', 'worker', 'review'];
const temperatureKnown = value => Number.isFinite(value) && value >= 0 && value <= 2;
const outputKnown = value => Number.isSafeInteger(value) && value > 0;
export function inferenceDemand(input = {}) {
  const phase = input.phase ?? 'worker';
  const complexity = input.complexity ?? 'standard';
  if (!phases.includes(phase) || !['simple', 'standard', 'hard'].includes(complexity)) throw Error('invalid-inference-demand');
  return { phase, complexity };
}
const fresh = (date, now) => Number.isFinite(Date.parse(date)) && Date.parse(date) <= now && now - Date.parse(date) <= 90 * 86400000;
const keyFor = effort => effort ? `reasoning-${effort}/v1` : 'default';
const cohortFor = e => JSON.stringify([e.source, e.metric, e.benchmarkVersion]);
const configurationFor = e => JSON.stringify([e.reasoningEffort ?? null, e.requestSettings.temperature]);
export function hasActiveToolLoop(context) {
  const last = context?.messages?.at(-1);
  return last?.role === 'toolResult' || (last?.role === 'assistant' && last.content?.some(b => b.type === 'toolCall'));
}

export function configureInference(candidates, input = {}, { taskType, now = Date.now(), previous, locked = false, requestSettings = {} } = {}) {
  const demand = inferenceDemand(input);
  const target = demand.complexity === 'simple' ? 'low' : demand.complexity === 'hard' ? 'high' : 'medium';
  if (requestSettings.temperature !== undefined && !temperatureKnown(requestSettings.temperature)) throw Error('invalid-inference-settings');
  return candidates.map(original => {
    const c = structuredClone(original);
    const supported = c.supportedParameters?.includes('reasoning') ? levels.filter(e => c.reasoningOptions?.efforts?.includes(e)
      && !(e === 'none' && c.reasoningOptions.mandatory)) : [];
    const options = supported.length ? supported : [undefined];
    const canSetTemperature = c.supportedParameters?.includes('temperature') === true;
    const isLocked = locked && previous?.endpointId === c.id;
    if (requestSettings.temperature !== undefined && !canSetTemperature) c.available = false;
    // A locked lane keeps the request configuration actually sent, including an
    // omitted temperature. New metadata cannot silently change a pending loop.
    let temperature = isLocked ? previous.requestSettings?.temperature ?? undefined : requestSettings.temperature;
    if (isLocked && ((temperature !== undefined && (!temperatureKnown(temperature) || !canSetTemperature))
      || (previous.requestSettings?.maxOutputTokens != null && previous.requestSettings.maxOutputTokens !== requestSettings.maxOutputTokens)
      || (requestSettings.temperature !== undefined && temperature !== requestSettings.temperature))) c.available = false;
    // Enumerate measured configurations only under the unchanged host output cap.
    // With no explicit temperature policy, a measured value may be CHOSEN and
    // sent. It is never treated as evidence for an unknown provider default.
    const evidence = (Array.isArray(c.configurationEvidence) ? c.configurationEvidence : []).filter(e => e && typeof e === 'object'
      && outputKnown(requestSettings.maxOutputTokens) && canSetTemperature
      && e.requestSettings?.maxOutputTokens === requestSettings.maxOutputTokens && temperatureKnown(e.requestSettings?.temperature)
      && (requestSettings.temperature === undefined || e.requestSettings.temperature === requestSettings.temperature)
      && (!isLocked || e.requestSettings.temperature === temperature)
      && e.modelId === c.modelId && e.taskType === taskType
      && typeof e.source === 'string' && e.source.length && typeof e.benchmarkVersion === 'string' && e.benchmarkVersion.length
      && typeof e.metric === 'string' && e.metric.length && fresh(e.evaluatedAt, now) && fresh(e.observedAt, now)
      && Number.isFinite(e.score) && e.score >= 0 && e.score <= 100
      && Object.hasOwn(e, 'reasoningEffort') && options.includes(e.reasoningEffort ?? undefined));
    const cohorts = new Set(evidence.map(cohortFor));
    const scores = new Map(); let conflicts = false;
    for (const e of evidence) {
      const key = JSON.stringify([cohortFor(e), configurationFor(e)]);
      if (scores.has(key) && scores.get(key) !== e.score) conflicts = true;
      scores.set(key, e.score);
    }
    let effort = [...options].sort((a, b) => Math.abs(levels.indexOf(a) - levels.indexOf(target))
      - Math.abs(levels.indexOf(b) - levels.indexOf(target)) || levels.indexOf(a) - levels.indexOf(b))[0];
    let measured;
    if (evidence.length && cohorts.size === 1 && !conflicts) {
      // Equal scores prefer lower effort; temperature only breaks a remaining
      // tie deterministically, not as a claim about creativity or quality.
      const ranked = [...evidence].sort((a, b) => b.score - a.score
        || levels.indexOf(a.reasoningEffort) - levels.indexOf(b.reasoningEffort)
        || a.requestSettings.temperature - b.requestSettings.temperature);
      measured = isLocked ? ranked.find(e => (e.reasoningEffort ?? undefined) === previous.reasoningEffort) : ranked[0];
      if (measured) { effort = measured.reasoningEffort ?? undefined; temperature = measured.requestSettings.temperature; }
    }
    const effortPrior = measured ? null : chooseAaEffortPrior(c.aaEffortObservation, { modelId: c.modelId,
      options, demand, now, locked: isLocked, lockedEffort: previous?.reasoningEffort });
    if (effortPrior) effort = effortPrior.reasoningEffort;
    if (isLocked) {
      effort = previous.reasoningEffort;
      if (!options.includes(effort)) c.available = false;
    }
    const explicitTemperature = temperature !== undefined && canSetTemperature && temperatureKnown(temperature);
    c.inference = effort || explicitTemperature ? { ...(effort ? { reasoningEffort: effort } : {}),
      ...(explicitTemperature ? { temperature } : {}) } : undefined;
    c.inferenceKey = `${keyFor(effort)}/out-${requestSettings.maxOutputTokens ?? 'unknown'}/temp-${explicitTemperature ? temperature : 'default-unknown'}`;
    if (isLocked && previous.inferenceKey && previous.inferenceKey !== c.inferenceKey) c.available = false;
    c.inferenceDecision = {
      demand, reasoningEffort: effort ?? null,
      requestSettings: { maxOutputTokens: requestSettings.maxOutputTokens ?? null, temperature: explicitTemperature ? temperature : null },
      basis: measured ? 'configuration-measurement' : effortPrior ? 'workload-heuristic-with-effort-prior' : 'workload-heuristic-with-model-prior',
      configurationEvidence: measured ?? null, effortPrior,
      modelPrior: c.quality ?? null,
      locked: isLocked,
      unknowns: measured ? ['endpoint-task-performance-not-established'] : effortPrior
        ? ['no-comparable-configuration-measurement', 'effort-prior-transfer-unverified', 'source-evaluation-date-unknown']
        : ['no-comparable-configuration-measurement', 'effort-effect-unmeasured'],
    };
    c.warnings = [...(c.warnings ?? []), ...(measured ? [] : [effortPrior
      ? `AA effort-specific prior ${isLocked ? 'for the retained configuration' : 'within a heuristic workload ceiling'}; not matched request settings or a task-success guarantee.`
      : 'Effort is a workload heuristic; the model prior is not an effort score.'])];
    return c;
  });
}
