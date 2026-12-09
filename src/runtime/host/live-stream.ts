import { AsyncLocalStorage } from 'node:async_hooks';
import type { PendingApproval } from './approval-gate.ts';

/** Ephemeral, in-memory live UI updates (streaming token deltas, task steps, and dispatch jobs).
 * Never persisted to SQLite and never substitutes for durable usage or settlement receipts. */

export type LiveStep = Readonly<{
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}>;

export type LiveDispatchJob = Readonly<{
  id: string;
  route: string;
  model: string;
  role: string;
  state: 'running' | 'completed' | 'failed';
  reason?: string;
  ecoTier?: string;
  startedAt: number;
  finishedAt?: number;
}>;

export type LiveEvent =
  | Readonly<{ kind: 'delta'; channel: 'text' | 'thinking'; text: string; workId: string; generationId: string; reset?: boolean }>
  | Readonly<{ kind: 'delta-done'; workId: string; generationId: string }>
  | Readonly<{ kind: 'steps'; workId: string; steps: readonly LiveStep[] }>
  | Readonly<{ kind: 'dispatch'; workId: string; jobs: readonly LiveDispatchJob[] }>
  | Readonly<{ kind: 'approvals'; workId: string; approvals: readonly PendingApproval[] }>;

const workContext = new AsyncLocalStorage<string>();
export function withLiveWorkContext<T>(workId: string, fn: () => T): T {
  return workContext.run(workId, fn);
}
export function currentLiveWorkId(): string | undefined {
  return workContext.getStore();
}

type Listener = (event: LiveEvent) => void;

class LiveStreamHub {
  private readonly listeners = new Set<Listener>();
  private readonly latestSteps = new Map<string, readonly LiveStep[]>();
  private readonly latestDispatches = new Map<string, LiveDispatchJob[]>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(event: LiveEvent): void {
    if (event.kind === 'steps') {
      if (event.steps.length) this.latestSteps.set(event.workId, event.steps);
      else this.latestSteps.delete(event.workId);
    }
    for (const listener of this.listeners) {
      try { listener(event); } catch { /* listener failure must never break inference */ }
    }
  }

  recordDispatch(workId: string, job: LiveDispatchJob): void {
    if (!this.latestDispatches.has(workId) && this.latestDispatches.size >= 32) {
      let evictKey: string | undefined;
      for (const [key, jobs] of this.latestDispatches.entries()) {
        if (!jobs.some(j => j.state === 'running')) { evictKey = key; break; }
      }
      evictKey ??= this.latestDispatches.keys().next().value;
      if (evictKey !== undefined) this.latestDispatches.delete(evictKey);
    }
    const list = [...(this.latestDispatches.get(workId) ?? [])];
    const idx = list.findIndex(item => item.id === job.id);
    if (idx >= 0) list[idx] = job;
    else list.push(job);
    const trimmed = list.slice(-8);
    this.latestDispatches.set(workId, trimmed);
    this.emit({ kind: 'dispatch', workId, jobs: trimmed });
  }

  dispatchesFor(workId: string): readonly LiveDispatchJob[] {
    return this.latestDispatches.get(workId) ?? [];
  }

  stepsFor(workId: string): readonly LiveStep[] {
    return this.latestSteps.get(workId) ?? [];
  }

  clearSteps(workId: string): void {
    if (!this.latestSteps.delete(workId)) return;
    this.emit({ kind: 'steps', workId, steps: [] });
  }
}

export const liveStreamHub = new LiveStreamHub();
