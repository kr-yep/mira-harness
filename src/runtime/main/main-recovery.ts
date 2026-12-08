import type { DatabaseSync } from 'node:sqlite';
import { hostname } from 'node:os';
import type { WorkAuthority, Binding } from './work-authority.ts';

/** Only trusted host code may construct decisions. Never registered as a model tool. */
export type RecoveryDecision = {
  outcome: 'not-sent' | 'completed' | 'sent-unknown' | 'pool-restored';
  evidence: string;
  executionStopped: true;
  /** Evidence only: never execute recovered tool calls or replay this as a model result. */
  receipt?: unknown;
};

/** Append-only recovery evidence alongside the original counted attempt. */
export class RecoveryLedger {
  private readonly db: DatabaseSync;
  private readonly table: 'calls' | 'agy_attempts';
  constructor(db: DatabaseSync, table: 'calls' | 'agy_attempts') {
    this.db=db;this.table=table;
    db.exec(`CREATE TABLE IF NOT EXISTS recovery_owners (
      id TEXT PRIMARY KEY, host TEXT NOT NULL, pid INTEGER NOT NULL, settled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS recovery_decisions (
      id TEXT PRIMARY KEY, originalState TEXT NOT NULL, decision TEXT NOT NULL, recordedAt INTEGER NOT NULL);`);
  }
  // Called within the reservation transaction, before asynchronous work.
  started(id: string): void {
    this.db.prepare('INSERT INTO recovery_owners VALUES (?,?,?,0)').run(id, hostname(), process.pid);
  }
  settled(id: string): void {
    this.db.prepare('UPDATE recovery_owners SET settled=1 WHERE id=?').run(id);
  }
  decisions(): { id: string; originalState: string; decision: RecoveryDecision; recordedAt: number }[] {
    return this.db.prepare('SELECT * FROM recovery_decisions ORDER BY rowid').all().map(row => ({
      id: String(row.id), originalState: String(row.originalState),
      decision: JSON.parse(String(row.decision)) as RecoveryDecision, recordedAt: Number(row.recordedAt),
    }));
  }
  reconcile(id: string, decision: RecoveryDecision): void {
    if (!decision || !['not-sent','completed','sent-unknown','pool-restored'].includes(decision.outcome) ||
      decision.executionStopped !== true || typeof decision.evidence !== 'string' || !decision.evidence.trim() ||
      decision.evidence.length > 16000 || (decision.outcome === 'completed' && decision.receipt == null))
      throw Error('invalid-recovery-decision');
    const encoded = JSON.stringify(decision);
    if (Buffer.byteLength(encoded) > 1024 * 1024) throw Error('recovery-evidence-too-large');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const old = this.db.prepare('SELECT decision FROM recovery_decisions WHERE id=?').get(id);
      if (old) {
        if (old.decision !== encoded) throw Error('reconciliation-conflict');
        this.db.exec('COMMIT'); return;
      }
      const row = this.db.prepare(`SELECT state FROM ${this.table} WHERE id=?`).get(id);
      if (!row || !['pending','running','unconfirmed','quota-exhausted','rate-limited'].includes(String(row.state)))
        throw Error('request-not-reconcilable');
      const quota = ['quota-exhausted','rate-limited'].includes(String(row.state));
      if ((decision.outcome === 'pool-restored') !== quota) throw Error('recovery-outcome-mismatch');
      const owner = this.db.prepare('SELECT * FROM recovery_owners WHERE id=?').get(id);
      if (owner && !owner.settled) {
        // PID reuse, inaccessible processes and foreign hosts are conservatively still live.
        if (owner.host !== hostname()) throw Error('recovery-executor-not-local');
        try { process.kill(Number(owner.pid), 0); throw Error('recovery-executor-still-live'); }
        catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
        }
      }
      // Legacy rows have no owner metadata: executionStopped requires independent host
      // process/transport evidence, not an inference from reopening or missing metadata.
      this.db.prepare('INSERT INTO recovery_decisions VALUES (?,?,?,?)')
        .run(id, String(row.state), encoded, Date.now());
      const state = decision.outcome === 'not-sent' ? 'not-started' : 'reconciled-' + decision.outcome;
      this.db.prepare(`UPDATE ${this.table} SET state=? WHERE id=?`).run(state, id);
      this.db.exec('COMMIT');
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }
}

/** Unfinished rows of the retired stage/verify/publish tools (before 2026-11-30) can no longer be checked, published
 * or discarded by Main, so they are retired when the work opens. Workspace files are never touched: what is on disk
 * stays as it is, and new writes compare each file with what Main last read. */
export function retireOldCandidates(authority: WorkAuthority, binding: Binding): string[] {
  authority.assertCurrent(binding);
  const released: string[] = [];
  for (const p of authority.pendingPublications()) {
    if (p.binding.workId !== binding.workId) continue;
    authority.discardPublication(p.id, 'retired-with-publication-tools-' + p.state); released.push(p.id);
  }
  return released;
}
