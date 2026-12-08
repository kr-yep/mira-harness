import { BudgetLedger } from '../../usage/budget.mjs';
import { amount } from '../../usage/money.mjs';

/** Owner spending ceiling for any paid route: USD 50 a month. Fixed policy, defined once (limits audit 2026-11-23). */
export const MONTHLY_SPEND_CEILING_MICROS=50_000_000;
export const OPENROUTER_MONTHLY_LIMIT_MICROS=MONTHLY_SPEND_CEILING_MICROS;
export function utcBudgetPeriod(now:number) {
  if(!Number.isSafeInteger(now)||now<0)throw Error('invalid-budget-time');
  return new Date(now).toISOString().slice(0,7);
}

/** Owner-controlled monthly accounting. No credential access, inference, automatic zero opening or reset. */
export class OpenRouterBudget {
  private readonly ledger:BudgetLedger;
  readonly limitMicros:number;
  private readonly now:()=>number;
  constructor(path:string,limitMicros=OPENROUTER_MONTHLY_LIMIT_MICROS,now:()=>number=Date.now) {
    amount(limitMicros);
    if(limitMicros>OPENROUTER_MONTHLY_LIMIT_MICROS)throw Error('openrouter-monthly-limit-exceeds-usd-50');
    this.limitMicros=limitMicros;this.now=now;
    // The owner may change the cap between runs; the ledger follows it and keeps every recorded charge.
    this.ledger=new BudgetLedger(path,{limitMicros,ownerLimit:true});
  }
  close(){this.ledger.close();}
  /** Host supplies evidence covering account-wide spend before this ledger takes over the period.
   * /key usage_monthly alone is not account-wide proof. Never exposed as a model tool. */
  confirmOpening(input:{period:string;scope:'account';openingSpentMicros:number;evidence:string}) {
    if(input.scope!=='account')throw Error('account-wide-opening-required');
    if(typeof input.evidence!=='string'||!input.evidence.trim()||input.evidence.length>200)throw Error('opening-evidence-required');
    if(input.period!==utcBudgetPeriod(this.now()))throw Error('opening-must-match-current-utc-month');
    return this.ledger.openPeriod(input.period,{openingSpentMicros:input.openingSpentMicros,openingEvidence:input.evidence});
  }
  resources() {
    const period=utcBudgetPeriod(this.now()),opening=this.ledger.periodOpening(period);
    const base={period,timezone:'UTC',monthlyLimitUsd:this.limitMicros/1_000_000,
      scope:'host-accounted-openrouter-spend',accountUsageObserved:false,
      pendingRequests:this.ledger.pendingRequests().length};
    if(!opening?.evidence)return {...base,state:'opening-required',spentUsd:null,committedUsd:null,availableUsd:null,
      pressure:{state:'unknown',basis:'committed-including-holds',notifyAtUsd:this.limitMicros*0.9/1_000_000}};
    const s=this.ledger.snapshot(period);
    return {...base,state:s.billingBlocked?'billing-blocked':s.overrunMicros>0?'over-budget':'recorded',
      spentUsd:(s.committedMicros-s.pendingMicros)/1_000_000,committedUsd:s.committedMicros/1_000_000,
      pressure:{state:s.committedMicros>=this.limitMicros?'at-limit':s.committedMicros>=this.limitMicros*0.9?'near-limit':'normal',
        basis:'committed-including-holds',notifyAtUsd:this.limitMicros*0.9/1_000_000},
      pendingUsd:s.pendingMicros/1_000_000,availableUsd:s.availableMicros/1_000_000,
      externalSpentUsd:s.externalSpentMicros/1_000_000,overrunUsd:s.overrunMicros/1_000_000};
  }
  reserve(input:{id:string;task:string;maxCostMicros:number}) {
    amount(input.maxCostMicros);
    const period=utcBudgetPeriod(this.now());
    if(!this.ledger.periodOpening(period)?.evidence)throw Error('account-wide-opening-required');
    // Tasks share the monthly envelope; Main need not ask the owner to budget each task.
    if(typeof input.task!=='string'||!/^[\w-]{1,80}$/.test(input.task))throw Error('invalid-budget-work-id');
    const task=period+':'+input.task;
    this.ledger.openTask(task,{limitMicros:this.limitMicros,ownerLimit:true});
    return this.ledger.reserve({...input,task,period});
  }
  settle(id:string,receipt:{actualCostMicros:number;evidence:string}){return this.ledger.settle(id,receipt);}
  noteReceipt(id:string,evidence:string){this.ledger.noteReceipt(id,evidence);}
  /** Host reconciles additional outside spend; repeated evidence IDs do not double charge. */
  recordExternalExpense(input:{id:string;period:string;costMicros:number;evidence:string}) {
    if(!this.ledger.periodOpening(input.period)?.evidence)throw Error('account-wide-opening-required');
    return this.ledger.recordExternalExpense(input);
  }
}
