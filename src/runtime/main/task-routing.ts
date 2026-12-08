import { readFileSync } from 'node:fs';
import type { QuotaEcoTier } from '../usage/quota-reserve.ts';

export type TaskRouteEntry = Readonly<{
  id: string;
  label: string;
  primary: string;
  ecoFallback: string;
  escalation: string;
  review: 'none' | 'cross-vendor-standard' | 'cross-vendor-top';
}>;

export type TaskRoutingSheet = Readonly<{
  schemaVersion: number;
  updatedAt: string;
  note: string;
  ecoPolicy: Readonly<{ conserveBandPercent: number; rule: string }>;
  tasks: readonly TaskRouteEntry[];
}>;

export type LearnedTaskPreference = Readonly<{
  taskType: string;
  route: string;
  learnedAt: number;
}>;

export type TaskPreferenceState = {
  learned: Record<string, LearnedTaskPreference>;
  lastManual: Record<string, { route: string; streak: number; at: number; lastEventId?: string; recentEventIds?: string[] }>;
};

export type TaskPreferenceStore = {
  load(): TaskPreferenceState | undefined;
  save(state: TaskPreferenceState): void;
};

const STREAK_TO_LEARN = 2;

export function loadTaskRoutingSheet(path = new URL('../../../config/task-routing-sheet.json', import.meta.url)): TaskRoutingSheet {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<TaskRoutingSheet>;
  if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.tasks) || !raw.tasks.length) {
    throw Error('invalid-task-routing-sheet');
  }
  const seen = new Set<string>();
  const tasks = raw.tasks.map(t => {
    if (!t || typeof t.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(t.id) || seen.has(t.id) ||
      typeof t.label !== 'string' || typeof t.primary !== 'string' || typeof t.ecoFallback !== 'string' ||
      typeof t.escalation !== 'string' || !['none', 'cross-vendor-standard', 'cross-vendor-top'].includes(t.review)) {
      throw Error('invalid-task-routing-sheet');
    }
    seen.add(t.id);
    return Object.freeze({ ...t });
  });
  return Object.freeze({
    schemaVersion: raw.schemaVersion,
    updatedAt: String(raw.updatedAt ?? ''),
    note: String(raw.note ?? ''),
    ecoPolicy: Object.freeze({
      conserveBandPercent: Number(raw.ecoPolicy?.conserveBandPercent ?? 20),
      rule: String(raw.ecoPolicy?.rule ?? ''),
    }),
    tasks: Object.freeze(tasks),
  });
}

/**
 * Learns long-term task routing preferences after the owner explicitly overrides
 * the same task category with the same route 2 times in a row.
 */
export class TaskPreferenceTracker {
  private state: TaskPreferenceState;
  private readonly store: TaskPreferenceStore;

  constructor(store: TaskPreferenceStore) {
    this.store = store;
    const saved = store.load();
    this.state = {
      learned: { ...(saved?.learned ?? {}) },
      lastManual: { ...(saved?.lastManual ?? {}) },
    };
  }

  private reload(): TaskPreferenceState {
    const saved = this.store.load();
    this.state = {
      learned: { ...(saved?.learned ?? {}) },
      lastManual: { ...(saved?.lastManual ?? {}) },
    };
    return this.state;
  }

  recordSelection(taskType: string, route: string, now = Date.now(), eventId?: string): { promoted: boolean; streak: number; deduplicated?: boolean; learned?: LearnedTaskPreference } {
    if (!/^[a-z0-9-]{1,40}$/.test(taskType) || !/^[a-z0-9_-]{1,40}$/.test(route)) {
      throw Error('invalid-task-preference');
    }
    this.reload();
    const prev = this.state.lastManual[taskType];
    const seenIds = prev?.recentEventIds ?? (prev?.lastEventId ? [prev.lastEventId] : []);
    if (eventId && seenIds.includes(eventId)) {
      return { promoted: false, streak: prev?.streak ?? 0, deduplicated: true, ...(this.state.learned[taskType] ? { learned: this.state.learned[taskType] } : {}) };
    }
    const streak = prev && prev.route === route ? prev.streak + 1 : 1;
    const nextIds = eventId ? [...seenIds, eventId].slice(-64) : seenIds;
    this.state.lastManual[taskType] = { route, streak, at: now, ...(eventId ? { lastEventId: eventId } : {}), ...(nextIds.length ? { recentEventIds: nextIds } : {}) };
    let promoted = false;
    if (streak >= STREAK_TO_LEARN) {
      this.state.learned[taskType] = { taskType, route, learnedAt: now };
      promoted = true;
    }
    this.store.save(structuredClone(this.state));
    return { promoted, streak, ...(promoted ? { learned: this.state.learned[taskType] } : {}) };
  }

  clear(taskType?: string): void {
    this.reload();
    if (taskType) {
      delete this.state.learned[taskType];
      delete this.state.lastManual[taskType];
    } else {
      this.state = { learned: {}, lastManual: {} };
    }
    this.store.save(structuredClone(this.state));
  }

  snapshot(): Readonly<TaskPreferenceState> {
    return structuredClone(this.reload());
  }
}

export function resolveTaskRoutingView(
  sheet: TaskRoutingSheet,
  prefs: Readonly<TaskPreferenceState>,
  routeTiers: Readonly<Record<string, QuotaEcoTier | undefined>>,
  paidRoutes: ReadonlySet<string> = new Set(['openrouter']),
) {
  return sheet.tasks.map(task => {
    const learned = prefs.learned[task.id];
    const preferred = learned?.route ?? task.primary;
    const preferredTier = routeTiers[preferred];
    const ecoTier = routeTiers[task.ecoFallback];
    // Never automatically shift a subscription route to any paid route via eco-conserve fallback (protection 2: no silent paid fallback).
    const allowEcoFallback = !paidRoutes.has(task.ecoFallback);
    const useEco = !learned && allowEcoFallback && preferredTier === 'conserve' && task.ecoFallback !== preferred && ecoTier === 'abundant';
    const recommended = useEco ? task.ecoFallback : preferred;
    return {
      id: task.id,
      label: task.label,
      recommended,
      ...(learned ? { source: 'learned-preference' as const } : useEco ? { source: 'eco-conserve-shift' as const, defaultPrimary: task.primary } : { source: 'sheet-default' as const }),
      escalation: task.escalation,
      review: task.review,
    };
  });
}
