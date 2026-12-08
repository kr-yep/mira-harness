import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

// An observation, not a reservation, permission, or a billing-mode switch.
// Callers still admit the current owner policy before sending a request.
export function observeIncludedHeadroom(status, now = Date.now(), maxUsedPercent = 80) {
  const o = status?.observation, age = now - Date.parse(status?.observedAt);
  return Number.isInteger(maxUsedPercent) && maxUsedPercent>0 && maxUsedPercent<=90
    && status?.available === true && Number.isFinite(age) && age >= 0 && age <= 3000
    && ['plus', 'pro', 'prolite'].includes(o?.plan) && o.accountMatches === true
    && o.ordinaryUsageAllowed === true && o.limitReached === false
    && typeof o.primaryUsedPercent === 'number' && o.primaryUsedPercent >= 0 && o.primaryUsedPercent < maxUsedPercent
    && (o.secondaryUsedPercent === null || typeof o.secondaryUsedPercent === 'number' && o.secondaryUsedPercent >= 0 && o.secondaryUsedPercent < maxUsedPercent)
    && o.creditsPresent === true && o.hasCredits === false && o.unlimitedCredits === false
    && o.creditBalanceIsZero === true && o.spendControlReached === false;
}

// Historical unknown usage remains an operational admission constraint. This
// reader cannot create a trial database, reserve a call, or manufacture a task.
export class LegacySubscriptionTrialUsage {
  #path; #db; #closed = false;
  constructor(path) { this.#path = path; }
  entries() {
    if (this.#closed) throw Error('legacy-usage-reader-closed');
    if (!this.#db) {
      if (!existsSync(this.#path)) return [];
      this.#db = new DatabaseSync(this.#path, {readOnly:true});
    }
    return this.#db.prepare('SELECT sequence,state FROM subscription_trial_attempts ORDER BY sequence').all();
  }
  close() { this.#db?.close(); this.#db = undefined; this.#closed = true; }
}
