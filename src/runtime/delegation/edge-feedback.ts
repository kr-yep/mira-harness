import { readFileSync } from 'node:fs';

type Candidate = { route: string; model: string };
type Outcome = { passed: boolean; wallMs: number; tokens: number };
type Sample = Candidate & Outcome & { id: string; taskType: string };
type TrialSeries = Candidate & { cases: Map<string, Outcome> };
export type EdgeComparison = Candidate & {medianTokens:number;medianWallMs:number;preservesSuccess:boolean};

const MIN_MATCHED_CASES = 3;
const field = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length <= limit && /^[a-zA-Z0-9][a-zA-Z0-9./:@_-]*$/.test(value);
const metric = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const candidateKey = ({ route, model }: Candidate) => JSON.stringify([route, model]);

function readEvidence(path: string) {
  try {
    const ledger = JSON.parse(readFileSync(path, 'utf8'));
    if (ledger?.enabled !== true) return undefined;
    if (!Array.isArray(ledger.samples)) return { invalid: true } as const;
    const tasks = new Map<string, Map<string, TrialSeries>>();
    for (const value of ledger.samples) {
      const s = value as Partial<Sample> | null;
      if (!s || !field(s.id, 120) || !field(s.taskType, 40) || !field(s.route, 40) ||
        !field(s.model, 160) || typeof s.passed !== 'boolean' || !metric(s.wallMs) || !metric(s.tokens)) {
        return { invalid: true } as const;
      }
      const entries = tasks.get(s.taskType) ?? new Map<string, TrialSeries>();
      const candidate = { route: s.route, model: s.model };
      const key = candidateKey(candidate);
      const series = entries.get(key) ?? { ...candidate, cases: new Map<string, Outcome>() };
      if (series.cases.has(s.id)) return { invalid: true } as const;
      series.cases.set(s.id, { passed: s.passed, wallMs: s.wallMs, tokens: s.tokens });
      entries.set(key, series);
      tasks.set(s.taskType, entries);
    }
    return { tasks };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return { invalid: true } as const;
  }
}

function median(values: number[]) {
  values.sort((a, b) => a - b);
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

export function edgeFeedback(path: string, allowed: Candidate[], taskTypes: string[],
  headroom:Record<string,number|undefined>={}, band=20) {
  const evidence = readEvidence(path);
  if (!evidence) return undefined;
  if (!evidence.tasks) return { state: 'invalid-evidence', note: 'Keep the existing routing policy.' };
  const keys = new Set(allowed.map(candidateKey));
  const tasks = taskTypes.flatMap(taskType => {
    const series = evidence.tasks.get(taskType);
    if (!series) return [];
    const candidates = [...series.entries()].filter(([key]) => keys.has(key)).map(([, value]) => value);
    const matched = candidates.length < 2 ? [] : [...candidates[0]!.cases.keys()].filter(id =>
      candidates.every(candidate => candidate.cases.has(id)));
    if (matched.length < MIN_MATCHED_CASES) return [{ taskType, state: 'insufficient-matched-evidence', matchedCases: matched.length }];

    const results = candidates.map(({ route, model, cases }) => {
      const outcomes = matched.map(id => cases.get(id)!);
      return { route, model, outcomes, headroom:headroom[route], passed: outcomes.filter(o => o.passed).length,
        medianWallMs: median(outcomes.map(o => o.wallMs)), medianTokens: median(outcomes.map(o => o.tokens)) };
    });
    const best = results.find(candidate => candidate.passed > 0 && results.every(other =>
      other === candidate || (other.outcomes.every((outcome, index) => !outcome.passed || candidate.outcomes[index]!.passed) &&
        (candidate.passed > other.passed || (candidate.medianWallMs <= other.medianWallMs &&
          candidate.medianTokens <= other.medianTokens &&
          (candidate.medianWallMs < other.medianWallMs || candidate.medianTokens < other.medianTokens))))));
    // Only offer a time/token trade-off if both choices preserve every observed success.
    const equivalent = results.filter(r => r.passed > 0 && results.every(other =>
      other.outcomes.every((outcome, index) => !outcome.passed || r.outcomes[index]!.passed)));
    // Compare only workers that preserved every observed success. Token counts here
    // include cache, so use actual remaining quota to break a speed/usage tradeoff.
    const ample=equivalent.filter(r=>r.headroom!==undefined&&r.headroom>band);
    const pool=ample.length?ample:equivalent;
    const rank=(r:typeof results[number])=>ample.length?r.medianWallMs:r.medianTokens;
    const winner=equivalent.length>1 && equivalent.every(r=>r.headroom!==undefined)
      ?pool.find(r=>pool.every(other=>r===other||rank(r)<rank(other))):undefined;
    const recommended=winner??best;
    const tradeoff = !recommended && equivalent.length > 1;
    const lowest = (key: 'medianWallMs' | 'medianTokens') => equivalent
      .filter(r => r[key] === Math.min(...equivalent.map(x => x[key])))
      .map(({ route, model }) => ({ route, model }));
    return [{ taskType, state: recommended ? 'recommended' : 'no-clear-winner', matchedCases: matched.length,
      ...(tradeoff ? { whenSpeedRequested: lowest('medianWallMs'), whenTokenSavingsRequested: lowest('medianTokens') } : {}),
      ...(recommended ? { recommended: { route: recommended.route, model: recommended.model },
        basis:winner?'quota-and-quality':'matched-outcomes' } : {}),
      comparisons: results.map(({ outcomes: _outcomes, ...metrics }) => ({...metrics,
        preservesSuccess: equivalent.some(r => r.route===metrics.route&&r.model===metrics.model)})) }];
  });
  return { state: 'advisory', tasks,
    note: 'Matched, verified task results for currently available worker models. Apply only to the same task type where the existing division of work and the owner allow a choice. Keep the current policy when evidence is inconclusive.' };
}
