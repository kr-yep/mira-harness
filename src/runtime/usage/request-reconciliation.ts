import { BudgetLedger } from '../../usage/budget.mjs';
import { WorkAuthority } from '../main/work-authority.ts';
import type { ChargeReceipt } from './durable-admission.ts';

/** Host-only evidence recording. Human outcome confirmation does not establish a provider's charge. */
export class RequestReconciliation {
  private readonly authority: WorkAuthority;
  private readonly ledger: BudgetLedger;
  constructor(authority: WorkAuthority, ledger: BudgetLedger) { this.authority = authority; this.ledger = ledger; }

  recordOutcome(id: string, decision: { outcome: 'completed' | 'not-completed'; evidence: string }): void {
    this.authority.recordRequestDecision(id, decision);
  }

  recordVerifiedCharge(id: string, receipt: ChargeReceipt): void {
    const binding = this.authority.requestBinding(id);
    if (!this.ledger.taskRequests(binding.workId).some((request: { id: string }) => request.id === id)) throw new Error('request-ledger-mismatch');
    // Only a trusted provider/accounting adapter should call this, never unvalidated HTTP/model JSON.
    this.ledger.settle(id, receipt);
  }
}
