import type {openMain} from './main.ts';

/** Everything openMain returns. Tests and host scripts may read the work authority and journal directly. */
export type MainHandle=Awaited<ReturnType<typeof openMain>>;
/** What the service layer may use: the handle without the work authority and journal, so the
 * compiler keeps MainService from reaching into the ledgers. Use readInputWithdrawal and
 * readContextTransition for the two authority reads it needs. */
export type MainPort=Omit<MainHandle,'authority'|'journal'>;
