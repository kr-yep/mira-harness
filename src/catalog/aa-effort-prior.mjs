import { createHash } from 'node:crypto';

export const AA_EFFORT_URL = 'https://artificialanalysis.ai/models/gpt-6-astra';
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const kind = 'aa-effort-observation/v1';
const validScore = n => Number.isFinite(n) && n >= 0 && n <= 100;

// Parse data, never execute the site's scripts. A layout/schema change fails
// closed. Raw HTML stays outside the distributable, small factual observation.
export function parseAaEffortObservation(html, { observedAt = new Date().toISOString() } = {}) {
  if (typeof html !== 'string' || Buffer.byteLength(html) > 8 * 1024 * 1024 || !Number.isFinite(Date.parse(observedAt))) throw Error('aa-observation-invalid');
  const versions = new Set([...html.matchAll(/Intelligence Index v(\d+\.\d+)\b/g)].map(m => m[1]));
  if (versions.size !== 1) throw Error('aa-benchmark-version-unknown');
  let flight = '';
  for (const m of html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) {
    const call = /^self\.__next_f\.push\(([\s\S]+)\)$/.exec(m[1].trim());
    if (!call) continue;
    try { const data = JSON.parse(call[1]); if (data[0] === 1 && typeof data[1] === 'string') flight += data[1]; } catch {}
  }
  const rows = new Map(); let nodes = 0;
  function walk(value, depth = 0) {
    if (++nodes > 1000000 || depth > 80) throw Error('aa-data-too-complex');
    if (!value || typeof value !== 'object') return;
    if (value.release?.slug === 'gpt-6-astra' && Object.hasOwn(value, 'intelligenceIndex')) {
      if (value.creator?.slug !== 'openai') throw Error('aa-model-identity-unknown');
      const effort = value.isReasoning === false
        ? (value.effort == null || value.effort.slug === 'none' ? 'none' : undefined)
        : value.isReasoning === true ? value.effort?.slug : undefined;
      if (!efforts.includes(effort) || !validScore(value.intelligenceIndex) || value.intelligenceIndexIsEstimated !== false) throw Error('aa-effort-score-unknown');
      const row = { reasoningEffort: effort, score: value.intelligenceIndex,
        benchmarkSecondsPerTask: Number.isFinite(value.intelligenceIndexTimePerTask) ? value.intelligenceIndexTimePerTask : null };
      if (rows.has(effort) && JSON.stringify(rows.get(effort)) !== JSON.stringify(row)) throw Error('aa-observation-conflict');
      rows.set(effort, row);
    }
    for (const child of Object.values(value)) walk(child, depth + 1);
  }
  for (const line of flight.split('\n')) {
    const colon = line.indexOf(':'); if (colon < 0) continue;
    let value; try { value = JSON.parse(line.slice(colon + 1)); } catch { continue; }
    walk(value);
  }
  if (rows.size < 2) throw Error('aa-effort-coverage-missing');
  return { kind, modelId: 'gpt-6-astra', source: AA_EFFORT_URL,
    sourceHash: createHash('sha256').update(html).digest('hex'), observedAt, evaluatedAt: null,
    metric: 'Artificial Analysis Intelligence Index', benchmarkVersion: `v${[...versions][0]}`, taskType: 'mixed-benchmark',
    requestSettings: { maxOutputTokens: null, temperature: null },
    attribution: 'Source: Artificial Analysis (https://artificialanalysis.ai/).',
    variants: [...rows.values()].sort((a, b) => efforts.indexOf(a.reasoningEffort) - efforts.indexOf(b.reasoningEffort)) };
}

// An effort-specific *prior*, not a matched configuration measurement or a
// document-success probability. The workload ceiling is explicitly heuristic;
// among its supported efforts, prefer observed quality, not price or score slack.
export function chooseAaEffortPrior(observation, { modelId, options, demand, now, locked = false, lockedEffort } = {}) {
  const o = observation, age = now - Date.parse(o?.observedAt);
  if (o?.kind !== kind || o.modelId !== modelId || o.source !== AA_EFFORT_URL
      || !/^[a-f0-9]{64}$/.test(o.sourceHash ?? '') || !/^v\d+\.\d+$/.test(o.benchmarkVersion ?? '')
      || o.metric !== 'Artificial Analysis Intelligence Index' || o.taskType !== 'mixed-benchmark'
      || !Number.isFinite(age) || age < 0 || age > 90 * 86400000 || !Array.isArray(o.variants)) return null;
  const ceiling = demand.phase === 'review' || demand.complexity === 'hard' ? 'xhigh'
    : demand.complexity === 'simple' ? 'low' : demand.phase === 'worker' ? 'medium' : 'high';
  const eligible = locked ? options.filter(e => e === lockedEffort)
    : options.filter(e => efforts.indexOf(e) >= 0 && efforts.indexOf(e) <= efforts.indexOf(ceiling));
  if (!eligible.length) return null;
  const scores = new Map();
  for (const row of o.variants) {
    if (!efforts.includes(row?.reasoningEffort) || !validScore(row.score) || scores.has(row.reasoningEffort)) return null;
    scores.set(row.reasoningEffort, row.score);
  }
  // Missing low-effort data cannot be filled with the high-effort score. Do not
  // choose a partially observed set and silently treat its unknown peers as bad.
  if (eligible.some(e => !scores.has(e))) return null;
  const reasoningEffort = [...eligible].sort((a, b) => scores.get(b) - scores.get(a) || efforts.indexOf(a) - efforts.indexOf(b))[0];
  return { reasoningEffort, score: scores.get(reasoningEffort), source: o.source, sourceHash: o.sourceHash,
    observedAt: o.observedAt, evaluatedAt: o.evaluatedAt ?? null, metric: o.metric, benchmarkVersion: o.benchmarkVersion,
    sourceTaskType: o.taskType, sourceRequestSettings: o.requestSettings, heuristicCeiling: ceiling,
    mode: locked ? 'retained-configuration-reference' : 'quality-ranked-within-heuristic-ceiling',
    compared: eligible.map(reasoningEffort => ({ reasoningEffort, score: scores.get(reasoningEffort) })) };
}
