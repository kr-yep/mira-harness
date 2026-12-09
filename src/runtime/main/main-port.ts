import type {openMain} from './main.ts';

/** Everything openMain returns. Tests and host scripts may read the work authority and journal directly. */
export type MainHandle=Awaited<ReturnType<typeof openMain>>;
/** What the service layer may use: the handle without the work authority and journal, so the
 * compiler keeps MainService from reaching into the ledgers. The handle provides
 * readInputWithdrawal, readContextTransition and readWorkRevision for the needed reads. */
export type MainPort=Omit<MainHandle,'authority'|'journal'>;
