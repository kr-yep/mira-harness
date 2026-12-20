import {join} from 'node:path';
import {decimalCeil} from '../../catalog/catalog.mjs';
import {openRouterRequest} from '../../providers/openrouter-http.mjs';
import {BudgetLedger} from '../../usage/budget.mjs';
import {tokenCost} from '../../usage/money.mjs';
import {readPiOpenRouterCredential} from '../providers/pi-openrouter-auth.ts';
import {MONTHLY_SPEND_CEILING_MICROS, utcBudgetPeriod} from '../usage/openrouter-budget.ts';
import {EdgeFreeError,routerTokenCount} from './edge-free.ts';

const MODEL = 'deepseek/deepseek-v4.1-flash';
const CANONICAL = 'deepseek/deepseek-v4.1-flash-20260910';
const MAX_OUTPUT = 512;
const MAX_PRICE = {prompt: 0.20, completion: 0.80, request: 0};
const MICROS = 1_000_000;
const nonnegative = (value: unknown): value is number => typeof value === 'number' &&
  Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER / MICROS;

/** Call only with owner-approved Edge limits and credits-only billing. The ledger covers this Edge installation. */
export async function edgePaidDispatch(piCli: string, brief: string, id: string, directory: string,
  limits: {perCallMicros: number; monthlyMicros: number; task: string}, signal?: AbortSignal, {
    credentialReader = readPiOpenRouterCredential,
    fetchImpl = globalThis.fetch,
    now = Date.now,
  } = {}) {
  const prepareStarted=performance.now();
  const {perCallMicros, monthlyMicros, task} = limits;
  if (![perCallMicros, monthlyMicros].every(v => Number.isSafeInteger(v) && v > 0) ||
      perCallMicros > monthlyMicros || monthlyMicros > MONTHLY_SPEND_CEILING_MICROS)
    throw new EdgeFreeError('not-started', 'edge-paid-invalid-limits');
  const bytes = Buffer.byteLength(brief);
  if (!brief.trim() || bytes > 12 * 1024) throw new EdgeFreeError('not-started', 'edge-paid-invalid-brief');
  // Allow two tokens per UTF-8 byte plus chat framing. This text-only request supplies no tools or plugins.
  const quote = tokenCost(bytes * 2 + 1024, MAX_PRICE.prompt * MICROS) +
    tokenCost(MAX_OUTPUT, MAX_PRICE.completion * MICROS);
  if (quote > perCallMicros) throw new EdgeFreeError('not-started', 'edge-paid-per-call-limit');

  let apiKey: string;
  try {
    apiKey = await credentialReader(piCli, signal);
  } catch {
    throw new EdgeFreeError('not-started', 'pi-openrouter-credential-unavailable');
  }
  const request = (path: string, body?: object) =>
    openRouterRequest(path, {apiKey, fetchImpl, signal, body});
  let key, credits;
  try {
    [key, credits] = await Promise.all([request('/key'), request('/credits')]).then(results => results.map(r => r?.data));
  } catch {
    throw new EdgeFreeError('not-started', 'edge-paid-account-unavailable');
  }
  const allowance = key?.limit_remaining;
  if (key?.is_management_key === true || !(allowance === null || nonnegative(allowance)) ||
      !nonnegative(credits?.total_credits) || !nonnegative(credits?.total_usage))
    throw new EdgeFreeError('not-started', 'edge-paid-account-unverified');
  const balanceMicros = Math.floor((credits.total_credits - credits.total_usage) * MICROS);
  const keyMicros = allowance === null ? Infinity : Math.floor(allowance * MICROS);

  const period = utcBudgetPeriod(now());
  let ledger;
  try {
    ledger = new BudgetLedger(join(directory, 'edge-openrouter-paid.sqlite'), {limitMicros: monthlyMicros, ownerLimit: true});
    // Scope is Edge's own spend. Current balance and key allowance are checked independently.
    ledger.openPeriod(period, {openingSpentMicros: 0, openingEvidence: 'edge-paid-origin'});
    ledger.openTask(task, {limitMicros: perCallMicros, ownerLimit: true});
    const funds = Math.min(balanceMicros, keyMicros);
    if (funds < ledger.snapshot(period).pendingMicros + quote)
      throw new EdgeFreeError('not-started', 'edge-paid-account-limit');
    if (signal?.aborted || utcBudgetPeriod(now()) !== period)
      throw new EdgeFreeError('not-started', 'edge-paid-preflight-stale');
    const reservation = ledger.reserve({id, period, task, maxCostMicros: quote});
    if (!reservation.granted) throw new EdgeFreeError('not-started', 'edge-paid-' + reservation.reason);
  } catch (error) {
    ledger?.close();
    if (error instanceof EdgeFreeError) throw error;
    throw new EdgeFreeError('not-started', 'edge-paid-reservation-unavailable');
  }

  try {
    const requestStarted=performance.now();
    const timings={prepare:Math.round(requestStarted-prepareStarted),request:0,settle:0};
    let raw, generation;
    try {
      raw = await request('/chat/completions', {
        model: MODEL, messages: [{role: 'user', content: brief}], max_tokens: MAX_OUTPUT, stream: false,
        reasoning: {effort: 'none'},
        provider: {allow_fallbacks: false, require_parameters: true, data_collection: 'deny', max_price: MAX_PRICE},
      });
      timings.request=Math.round(performance.now()-requestStarted);
      if (typeof raw?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,180}$/.test(raw.id)) throw Error();
      ledger.noteReceipt(id, raw.id);
      // The generation index can lag behind a successful completion. Prefer its inline bill.
      generation = nonnegative(raw.usage?.cost) && typeof raw.usage.is_byok === 'boolean'
        ? {id: raw.id, total_cost: raw.usage.cost, is_byok: raw.usage.is_byok}
        : (await request('/generation?id=' + raw.id))?.data;
      if (generation?.id !== raw.id || !nonnegative(generation.total_cost)) throw Error();
      if (generation.is_byok === true) {
        // An upstream provider billed directly. Leave the hold and disable this ledger pending review.
        ledger.markAuditConflict(id, decimalCeil(String(generation.total_cost), 6));
      }
      if (generation.is_byok !== false) throw Error();
    } catch {
      throw new EdgeFreeError('unconfirmed', 'edge-paid-billing-unconfirmed');
    }
    const expected = raw.model === MODEL || raw.model === CANONICAL;
    const receipt = {model:expected?raw.model:MODEL,tokens:routerTokenCount(raw.usage?.total_tokens),
      cache:routerTokenCount(raw.usage?.prompt_tokens_details?.cached_tokens),cost:generation.total_cost,timings};
    const actualCostMicros = decimalCeil(String(receipt.cost), 6);
    try {
      ledger.settle(id, {actualCostMicros, evidence: raw.id});
      if (actualCostMicros > quote || !expected) ledger.markAuditConflict(id, actualCostMicros);
    } catch {
      throw meteredError('unconfirmed', 'edge-paid-settlement-unconfirmed', receipt);
    } finally{timings.settle=Math.max(0,Math.round(performance.now()-requestStarted)-timings.request);}
    if (actualCostMicros > quote || !expected)
      throw meteredError('failed', 'edge-paid-unexpected-model-or-cost', receipt);
    const choice = raw.choices?.[0], response = choice?.message?.content;
    if (choice?.finish_reason !== 'stop' || typeof response !== 'string' || !response.trim())
      throw meteredError('failed', choice?.finish_reason === 'length' ? 'edge-paid-length' : 'edge-paid-no-complete-answer', receipt);
    return {response, ...receipt};
  } finally {
    ledger.close();
  }
}

function meteredError(state: EdgeFreeError['state'], message: string, receipt: EdgeFreeError['receipt']) {
  const error = new EdgeFreeError(state, message);
  error.receipt = receipt;
  return error;
}
