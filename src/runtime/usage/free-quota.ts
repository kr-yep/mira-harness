import { DatabaseSync } from 'node:sqlite';

export type FreeObservation = { startedAt: number; observedAt: number; used: number; limit: number; remaining: number };
const day = (time: number) => new Date(time).toISOString().slice(0, 10);
const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** One file per account pool, shared by all Mira runtimes using it. Attempts are never refunded. */
export class FreeQuota {
  private readonly db: DatabaseSync;
  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS free_days(day TEXT PRIMARY KEY, opening INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS free_attempts(id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0);`);
  }
  close(): void { this.db.close(); }
  reserve(id: string, observation: FreeObservation, now: number): void {
    if (!/^[a-zA-Z0-9_:.-]{1,200}$/.test(id) || !natural(now) ||
        !Object.values(observation).every(natural) || observation.startedAt > observation.observedAt ||
        observation.observedAt > now || now - observation.startedAt > 30_000 ||
        day(observation.startedAt) !== day(now) || observation.limit < 1 || observation.limit > 1000 ||
        observation.remaining > Math.max(0, observation.limit - observation.used)) throw new Error('invalid-free-quota-observation');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM free_attempts WHERE id=?').get(id)) throw new Error('duplicate-free-attempt');
      const latest = Number(this.db.prepare('SELECT COALESCE(MAX(at),0) AS at FROM free_attempts').get()?.at);
      if (now < latest) throw new Error('free-quota-clock-regressed');
      const utcDay = day(now);
      this.db.prepare('INSERT OR IGNORE INTO free_days VALUES (?,?)').run(utcDay, observation.used);
      const opening = Number(this.db.prepare('SELECT opening FROM free_days WHERE day=?').get(utcDay)?.opening);
      const local = Number(this.db.prepare('SELECT COUNT(*) AS n FROM free_attempts WHERE day=?').get(utcDay)?.n);
      // Include unfinished calls and calls begun during the account observation; do not assume the server counted them.
      const uncovered = Number(this.db.prepare('SELECT COUNT(*) AS n FROM free_attempts WHERE day=? AND (completed=0 OR at>=?)')
        .get(utcDay, observation.startedAt)?.n);
      if (opening + local >= observation.limit || uncovered >= observation.remaining) throw new Error('free-daily-limit');
      const recent = Number(this.db.prepare('SELECT COUNT(*) AS n FROM free_attempts WHERE at>?').get(now - 60_000)?.n);
      if (recent >= 20) throw new Error('free-minute-limit');
      this.db.prepare('INSERT INTO free_attempts(id,day,at) VALUES (?,?,?)').run(id, utcDay, now);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  complete(id: string): void {
    if (this.db.prepare('UPDATE free_attempts SET completed=1 WHERE id=?').run(id).changes !== 1) throw new Error('unknown-free-attempt');
  }
  count(utcDay: string): number {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM free_attempts WHERE day=?').get(utcDay)?.n);
  }
}
