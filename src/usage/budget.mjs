import { DatabaseSync } from 'node:sqlite';
import { amount, MONTHLY_LIMIT, sumAmounts } from './money.mjs';

function identifier(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) {
    throw new TypeError('invalid identifier');
  }
  return value;
}

function periodKey(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new TypeError('period must be YYYY-MM');
  }
  return value;
}

// Durable accounting component, NOT a security boundary against its caller.
// Caller owns period/timezone selection and must not dispatch on repeated reservations.
export class BudgetLedger {
  #db;

  // ownerLimit: the limit is the owner's current setting, so a changed value replaces the stored one instead of refusing to open.
  constructor(path, { limitMicros = MONTHLY_LIMIT, ownerLimit = false } = {}) {
    amount(limitMicros);
    if (limitMicros > MONTHLY_LIMIT) throw new RangeError('monthly limit exceeds USD 100');
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS policy (
          id INTEGER PRIMARY KEY CHECK (id = 1), limit_micros INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS periods (
          id TEXT PRIMARY KEY, opening_micros INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS period_evidence (
          period TEXT PRIMARY KEY REFERENCES periods(id), evidence TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY, limit_micros INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS external_expenses (
          id TEXT PRIMARY KEY, period TEXT NOT NULL REFERENCES periods(id), cost_micros INTEGER NOT NULL, evidence TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS requests (
          id TEXT PRIMARY KEY,
          period TEXT NOT NULL REFERENCES periods(id),
          task TEXT NOT NULL REFERENCES tasks(id),
          reserved_micros INTEGER NOT NULL,
          actual_micros INTEGER,
          evidence TEXT
        );
        CREATE TABLE IF NOT EXISTS audits (
          request TEXT PRIMARY KEY REFERENCES requests(id), actual_micros INTEGER NOT NULL, checked_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS audit_conflicts (
          request TEXT PRIMARY KEY REFERENCES requests(id), reported_micros INTEGER NOT NULL
        );
      `);
      this.#transaction(() => {
        this.#db.prepare('INSERT OR IGNORE INTO policy VALUES (1, ?)').run(limitMicros);
        if (ownerLimit) this.#db.prepare('UPDATE policy SET limit_micros = ? WHERE id = 1').run(limitMicros);
        if (this.#limit() !== limitMicros) throw new Error('existing budget policy differs');
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() { this.#db.close(); }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #limit() {
    return this.#db.prepare('SELECT limit_micros FROM policy WHERE id = 1').get().limit_micros;
  }

  // Opening spend must be supplied explicitly; creating a ledger is not a fresh billing month.
  openPeriod(period, { openingSpentMicros, openingEvidence } = {}) {
    periodKey(period);
    amount(openingSpentMicros, 'openingSpentMicros');
    if (openingEvidence !== undefined) identifier(openingEvidence);
    return this.#transaction(() => {
      this.#db.prepare('INSERT OR IGNORE INTO periods VALUES (?, ?)').run(period, openingSpentMicros);
      const row = this.#db.prepare('SELECT * FROM periods WHERE id = ?').get(period);
      if (row.opening_micros !== openingSpentMicros) throw new Error('opening spend differs');
      if (openingEvidence !== undefined) {
        this.#db.prepare('INSERT OR IGNORE INTO period_evidence VALUES (?,?)').run(period, openingEvidence);
        if (this.#db.prepare('SELECT evidence FROM period_evidence WHERE period=?').get(period).evidence !== openingEvidence)
          throw new Error('opening evidence differs');
      }
      return this.#snapshot(period);
    });
  }

  periodOpening(period) {
    periodKey(period);
    const row = this.#db.prepare(`SELECT p.opening_micros AS spentMicros, e.evidence FROM periods p
      LEFT JOIN period_evidence e ON e.period=p.id WHERE p.id=?`).get(period);
    return row ? { spentMicros: row.spentMicros, evidence: row.evidence ?? null } : null;
  }

  recordExternalExpense({ id, period, costMicros, evidence }) {
    identifier(id); periodKey(period); amount(costMicros); identifier(evidence);
    return this.#transaction(() => {
      const old = this.#db.prepare('SELECT * FROM external_expenses WHERE id=?').get(id);
      if (old && (old.period !== period || old.cost_micros !== costMicros || old.evidence !== evidence)) throw new Error('expense-conflict');
      if (!old) this.#db.prepare('INSERT INTO external_expenses VALUES(?,?,?,?)').run(id, period, costMicros, evidence);
      return { duplicate: Boolean(old), ...this.#snapshot(period) };
    });
  }

  /** @param {string} task @param {{limitMicros:number;ownerLimit?:boolean}} options */
  openTask(task, { limitMicros, ownerLimit = false }) {
    identifier(task);
    amount(limitMicros);
    if (limitMicros > this.#limit()) throw new RangeError('task limit exceeds monthly limit');
    this.#transaction(() => {
      this.#db.prepare('INSERT OR IGNORE INTO tasks VALUES (?, ?)').run(task, limitMicros);
      if (ownerLimit) this.#db.prepare('UPDATE tasks SET limit_micros = ? WHERE id = ?').run(limitMicros, task);
      const row = this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(task);
      if (row.limit_micros !== limitMicros) throw new Error('existing task policy differs');
    });
  }

  #snapshot(period) {
    const row = this.#db.prepare('SELECT * FROM periods WHERE id = ?').get(period);
    if (!row) throw new Error('period not initialized');
    const settled = this.#db.prepare(`
      SELECT COALESCE(SUM(actual_micros), 0) AS total FROM requests WHERE period = ?
    `).get(period).total;
    // Unresolved requests from ALL months retain their holds after rollover.
    const pending = this.#db.prepare(`
      SELECT COALESCE(SUM(reserved_micros), 0) AS total FROM requests WHERE actual_micros IS NULL
    `).get().total;
    const external = this.#db.prepare('SELECT COALESCE(SUM(cost_micros),0) AS total FROM external_expenses WHERE period=?').get(period).total;
    const committedMicros = sumAmounts(row.opening_micros, settled, pending, external);
    const limitMicros = this.#limit();
    const billingBlocked = this.#db.prepare('SELECT COUNT(*) AS n FROM audit_conflicts').get().n > 0;
    return {
      period, limitMicros, committedMicros, pendingMicros: pending, externalSpentMicros: external,
      availableMicros: billingBlocked ? 0 : Math.max(0, limitMicros - committedMicros),
      billingBlocked,
      overrunMicros: Math.max(0, committedMicros - limitMicros),
    };
  }

  snapshot(period) {
    periodKey(period);
    return this.#transaction(() => this.#snapshot(period));
  }

  #taskSnapshot(task) {
    const row = this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(task);
    if (!row) throw new Error('task not initialized');
    const committedMicros = amount(this.#db.prepare(`
      SELECT COALESCE(SUM(COALESCE(actual_micros, reserved_micros)), 0) AS total
      FROM requests WHERE task = ?
    `).get(task).total);
    return {
      task, limitMicros: row.limit_micros, committedMicros,
      availableMicros: Math.max(0, row.limit_micros - committedMicros),
      overrunMicros: Math.max(0, committedMicros - row.limit_micros),
    };
  }

  taskSnapshot(task) {
    identifier(task);
    return this.#transaction(() => this.#taskSnapshot(task));
  }

  reserve({ id, period, task, maxCostMicros }) {
    identifier(id);
    periodKey(period);
    identifier(task);
    amount(maxCostMicros);
    return this.#transaction(() => {
      const existing = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
      if (existing) {
        if (existing.period !== period || existing.task !== task || existing.reserved_micros !== maxCostMicros) {
          throw new Error('reservation id conflict');
        }
        // Replaying this ID never grants permission to send another request.
        return { granted: false, reason: 'duplicate-request' };
      }
      if (this.#db.prepare('SELECT COUNT(*) AS n FROM audit_conflicts').get().n) return { granted: false, reason: 'billing-discrepancy' };
      const budget = this.#snapshot(period);
      const taskBudget = this.#taskSnapshot(task);
      if (budget.overrunMicros > 0 || maxCostMicros > budget.availableMicros) {
        return { granted: false, reason: 'monthly-budget' };
      }
      if (taskBudget.overrunMicros > 0 || maxCostMicros > taskBudget.availableMicros) {
        return { granted: false, reason: 'task-budget' };
      }
      this.#db.prepare('INSERT INTO requests (id, period, task, reserved_micros) VALUES (?, ?, ?, ?)')
        .run(id, period, task, maxCostMicros);
      return { granted: true, reservedMicros: maxCostMicros };
    });
  }

  noteReceipt(id, evidence) {
    identifier(id); identifier(evidence);
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
      if (!row) throw new Error('unknown request');
      if (row.evidence !== null && row.evidence !== evidence) throw new Error('receipt conflict');
      this.#db.prepare('UPDATE requests SET evidence = ? WHERE id = ?').run(evidence, id);
    });
  }

  auditConflicts() {
    return this.#db.prepare('SELECT request AS requestId, reported_micros AS reportedMicros FROM audit_conflicts').all();
  }

  markAuditConflict(id, reportedMicros) {
    identifier(id); amount(reportedMicros);
    this.#transaction(() => {
      this.#db.prepare('INSERT OR REPLACE INTO audit_conflicts VALUES(?,?)').run(id, reportedMicros);
      this.#db.prepare('DELETE FROM audits WHERE request=?').run(id);
    });
  }

  markAudited(id, { actualCostMicros, evidence, checkedAt = new Date().toISOString() }) {
    identifier(id); amount(actualCostMicros); identifier(evidence);
    if (!Number.isFinite(Date.parse(checkedAt))) throw new Error('invalid-audit-time');
    this.#transaction(() => {
      const row = this.#db.prepare('SELECT * FROM requests WHERE id=?').get(id);
      if (!row || row.actual_micros !== actualCostMicros || row.evidence !== evidence
          || this.#db.prepare('SELECT 1 FROM audit_conflicts WHERE request=?').get(id)) throw new Error('audit-conflict');
      this.#db.prepare('INSERT OR REPLACE INTO audits VALUES(?,?,?)').run(id, actualCostMicros, checkedAt);
    });
  }

  taskRequests(task) {
    identifier(task);
    return this.#transaction(() => this.#db.prepare(`
      SELECT r.id, r.period, r.task, r.reserved_micros AS reservedMicros,
        r.actual_micros AS actualMicros, r.evidence AS receiptId, a.checked_at AS auditedAt
      FROM requests r LEFT JOIN audits a ON a.request=r.id AND a.actual_micros=r.actual_micros
      WHERE r.task = ? ORDER BY r.rowid
    `).all(task));
  }

  pendingRequests() {
    return this.#transaction(() => this.#db.prepare(`
      SELECT id, period, task, reserved_micros AS reservedMicros, evidence AS receiptId
      FROM requests WHERE actual_micros IS NULL ORDER BY rowid
    `).all());
  }

  // Only settle when actual charges are known, including confirmed zero-charge failures.
  // A timeout has no settlement call: its durable reservation remains pending.
  settle(id, { actualCostMicros, evidence } = {}) {
    identifier(id);
    amount(actualCostMicros);
    identifier(evidence); // non-sensitive receipt/reference, not model content
    return this.#transaction(() => {
      const row = this.#db.prepare('SELECT * FROM requests WHERE id = ?').get(id);
      if (!row) throw new Error('unknown request');
      if (row.evidence !== null && row.evidence !== evidence) throw new Error('settlement conflict');
      if (row.actual_micros !== null) {
        if (row.actual_micros !== actualCostMicros || row.evidence !== evidence) {
          throw new Error('settlement conflict');
        }
        return { duplicate: true, ...this.#snapshot(row.period) };
      }
      // Record unexpected overruns honestly; do not clamp or discard real charges.
      this.#db.prepare('UPDATE requests SET actual_micros = ?, evidence = ? WHERE id = ?')
        .run(actualCostMicros, evidence, id);
      return {
        duplicate: false,
        estimateExceeded: actualCostMicros > row.reserved_micros,
        ...this.#snapshot(row.period),
      };
    });
  }
}
