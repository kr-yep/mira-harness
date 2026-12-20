import {join} from 'node:path';
import {OpenRouterError, openRouterRequest} from '../../providers/openrouter-http.mjs';
import {readPiOpenRouterCredential} from '../providers/pi-openrouter-auth.ts';
import {FreeQuota} from '../usage/free-quota.ts';

type RouterTimings={request:number;prepare?:number;settle?:number};
type RouterReceipt={model:string;tokens:number|null;cache:number|null;cost:number|null;timings:RouterTimings};

export function routerTokenCount(value:unknown):number|null{
  return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;
}

export class EdgeFreeError extends Error {
  readonly state: 'not-started' | 'failed' | 'unconfirmed';
  receipt?:RouterReceipt;

  constructor(state: EdgeFreeError['state'], code: string) {
    super(code);
    this.state = state;
  }
}

export async function edgeFreeAvailable(piCli: string, signal?: AbortSignal): Promise<boolean> {
  if (/^(1|true)$/i.test(process.env.PI_OFFLINE ?? '') || signal?.aborted) return false;
  try {
    await readPiOpenRouterCredential(piCli, signal);
    return true;
  } catch {
    return false;
  }
}

/** Reserve one attempt in the account ledger before sending the host's evidence selection prompt. */
export async function edgeFreeDispatch(piCli: string, brief: string, id: string, directory: string,
  reserveMaxUsed: number, signal?: AbortSignal, {
  credentialReader = readPiOpenRouterCredential,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}): Promise<RouterReceipt&{response:string}> {
  const prepareStarted=performance.now();
  if (!brief.trim() || Buffer.byteLength(brief) > 64 * 1024)
    throw new EdgeFreeError('not-started', 'edge-free-invalid-brief');

  let apiKey: string;
  try {
    apiKey = await credentialReader(piCli, signal);
  } catch {
    throw new EdgeFreeError('not-started', 'pi-openrouter-credential-unavailable');
  }
  if (signal?.aborted) throw new EdgeFreeError('not-started', 'edge-free-aborted');

  const startedAt = now();
  let key;
  try {
    key = (await openRouterRequest('/key', {apiKey, signal, fetchImpl}))?.data;
  } catch {
    throw new EdgeFreeError('not-started', 'edge-free-quota-unavailable');
  }
  const observedAt = now();
  const counter = key?.free_model_daily_requests;
  const natural = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (key?.is_management_key === true || !(key?.limit_remaining === null || naturalAllowance(key?.limit_remaining)) ||
      !counter || ![counter.used, counter.limit, counter.remaining].every(natural) ||
      counter.limit < 1 || counter.limit > 1000 || counter.remaining > Math.max(0, counter.limit - counter.used))
    throw new EdgeFreeError('not-started', 'edge-free-quota-unavailable');
  if (!Number.isFinite(reserveMaxUsed) || reserveMaxUsed <= 0 || reserveMaxUsed > 100)
    throw new EdgeFreeError('not-started', 'edge-free-invalid-reserve');
  const limit = Math.floor(counter.limit * reserveMaxUsed / 100);
  const remaining = Math.max(0, counter.remaining - (counter.limit - limit));
  if (remaining === 0) throw new EdgeFreeError('not-started', 'edge-free-reserve-reached');
  if (signal?.aborted) throw new EdgeFreeError('not-started', 'edge-free-aborted');

  let quota: FreeQuota | undefined;
  try {
    quota = new FreeQuota(join(directory, 'openrouter-free.sqlite'));
    quota.reserve(id, {startedAt, observedAt, used: counter.used, limit, remaining}, now());
  } catch (error) {
    quota?.close();
    const code = error instanceof Error && ['duplicate-free-attempt', 'free-daily-limit', 'free-minute-limit'].includes(error.message)
      ? error.message : 'edge-free-quota-unavailable';
    throw new EdgeFreeError('not-started', code);
  }
  const prepare=Math.round(performance.now()-prepareStarted);
  try {
    const result = await select(apiKey, brief, fetchImpl, signal);
    const settleStarted=performance.now();
    try {
      quota.complete(id);
    } catch {
      throw new EdgeFreeError('unconfirmed', 'edge-free-quota-settlement-failed');
    }
    return {...result,timings:{...result.timings,prepare,settle:Math.round(performance.now()-settleStarted)}};
  } catch(error) {
    if(error instanceof EdgeFreeError&&error.receipt)
      error.receipt.timings.prepare=prepare;
    throw error;
  } finally {
    quota.close();
  }
}

const naturalAllowance = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

async function select(apiKey: string, brief: string, fetchImpl: typeof fetch, signal?: AbortSignal) {
  const requestStarted=performance.now();
  let result;
  try {
    result = await openRouterRequest('/chat/completions', {apiKey, signal, fetchImpl, body: {
      model: 'openrouter/free',
      messages: [{role: 'user', content: brief}],
      max_tokens: 2048,
      stream: false,
      provider: {
        allow_fallbacks: false,
        data_collection: 'deny',
        max_price: {prompt: 0, completion: 0, request: 0},
      },
    }});
  } catch (error) {
    if (error instanceof OpenRouterError) {
      if (['offline', 'invalid-request-options'].includes(error.code))
        throw new EdgeFreeError('not-started', 'edge-free-' + error.code);
      if (error.status && [400, 401, 402, 403, 404, 413, 422, 429].includes(error.status))
        throw new EdgeFreeError('failed', 'edge-free-http-' + error.status);
    }
    throw new EdgeFreeError('unconfirmed', 'edge-free-outcome-unconfirmed');
  }

  const model = result?.model, choice = result?.choices?.[0];
  const content = choice?.message?.content, usage = result?.usage;
  if (typeof model !== 'string' || !/^[~\w.-]+\/[\w.-]+:free$/.test(model) ||
      (usage?.cost != null && usage.cost !== 0))
    throw new EdgeFreeError('unconfirmed', 'edge-free-model-or-price-unverified');
  const receipt:RouterReceipt={model,tokens:routerTokenCount(usage?.total_tokens),
    cache:routerTokenCount(usage?.prompt_tokens_details?.cached_tokens),cost:usage?.cost??null,
    timings:{request:Math.round(performance.now()-requestStarted)}};
  if (choice?.finish_reason !== 'stop' || typeof content !== 'string' || !content.trim()) {
    const error=new EdgeFreeError('failed',choice?.finish_reason==='length'?'edge-free-length':'edge-free-no-complete-answer');
    error.receipt=receipt;
    throw error;
  }
  return {response:content,...receipt};
}
