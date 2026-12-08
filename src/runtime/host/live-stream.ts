/** Ephemeral, in-memory live UI updates (streaming token deltas and task steps).
 * Never persisted to SQLite and never substitutes for durable usage or settlement receipts. */

export type LiveStep = Readonly<{
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed';
}>;

export type LiveEvent =
  | Readonly<{ kind: 'delta'; channel: 'text' | 'thinking'; text: string; workId?: string; reset?: boolean }>
  | Readonly<{ kind: 'delta-done'; workId?: string }>
  | Readonly<{ kind: 'steps'; workId: string; steps: readonly LiveStep[] }>;

type Listener = (event: LiveEvent) => void;

class LiveStreamHub {
  private readonly listeners = new Set<Listener>();
  private readonly latestSteps = new Map<string, readonly LiveStep[]>();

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

  stepsFor(workId: string): readonly LiveStep[] {
    return this.latestSteps.get(workId) ?? [];
  }

  clearSteps(workId: string): void {
    if (!this.latestSteps.delete(workId)) return;
    this.emit({ kind: 'steps', workId, steps: [] });
  }
}

export const liveStreamHub = new LiveStreamHub();
