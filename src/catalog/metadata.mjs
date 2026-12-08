import { AA_EFFORT_URL } from './aa-effort-prior.mjs';

// Only public metadata GETs. No credentials, arbitrary hosts, POSTs or inference APIs.
const ORIGIN = 'https://openrouter.ai';
export const MODELS_URL = `${ORIGIN}/api/v1/models`;
export const AA_ATTRIBUTION = 'Source: Artificial Analysis (https://artificialanalysis.ai/) via OpenRouter (https://openrouter.ai/).';

export function modelId(value) {
  if (typeof value !== 'string' || value.length > 200
      || !/^[a-z0-9_.-]+\/[a-z0-9_.:-]+$/i.test(value)
      || value.includes('..')) throw new TypeError('invalid model ID');
  return value;
}

export function endpointsUrl(id) {
  return `${ORIGIN}/api/v1/models/${modelId(id).split('/').map(encodeURIComponent).join('/')}/endpoints`;
}

export class MetadataError extends Error {
  constructor(code, status = undefined) {
    super(`Metadata request failed: ${code}${status === undefined ? '' : ` (HTTP ${status})`}`);
    this.name = 'MetadataError';
    this.code = code;
    this.status = status;
  }
}

/** @param {string} url
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal, offline?: boolean}} options */
export async function fetchMetadata(url, {
  fetchImpl = globalThis.fetch, timeoutMs = 15000, maxBytes = 8 * 1024 * 1024, signal,
  offline = ['1', 'true'].includes(process.env.PI_OFFLINE?.toLowerCase()),
} = {}) {
  if (offline) throw new MetadataError('offline');
  const html = url === AA_EFFORT_URL;
  if (url !== MODELS_URL && !html) {
    const match = typeof url === 'string' && /^https:\/\/openrouter\.ai\/api\/v1\/models\/([^/]+)\/([^/]+)\/endpoints$/.exec(url);
    try {
      if (!match || endpointsUrl(`${decodeURIComponent(match[1])}/${decodeURIComponent(match[2])}`) !== url) {
        throw new Error('not canonical');
      }
    } catch { throw new MetadataError('url-not-allowed'); }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0
      || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new TypeError('invalid request bounds');
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  // Race also bounds a non-cooperative test transport; real fetch receives the signal.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new MetadataError('aborted-or-timeout'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (controller.signal.aborted) onAbort();
  });
  const request = (async () => {
    controller.signal.throwIfAborted();
    const response = await fetchImpl(url, {
      method: 'GET', redirect: 'error', credentials: 'omit',
      headers: { Accept: html ? 'text/html' : 'application/json' }, signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new MetadataError('http-error', response.status);
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes(html ? 'text/html' : 'application/json')) {
      await response.body?.cancel();
      throw new MetadataError('content-type');
    }
    const declared = Number(response.headers.get('content-length'));
    if (declared > maxBytes) {
      await response.body?.cancel();
      throw new MetadataError('body-too-large');
    }
    if (!response.body) throw new MetadataError('empty-body');
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new MetadataError('body-too-large');
        }
        chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString('utf8');
      return html ? text : JSON.parse(text);
    } finally { reader.releaseLock(); }
  })();
  try {
    return await Promise.race([request, aborted]);
  } catch (error) {
    // Do not expose response bodies, transport errors, URLs supplied by redirects, or headers.
    if (error instanceof MetadataError) throw error;
    throw new MetadataError(controller.signal.aborted ? 'aborted-or-timeout' : 'invalid-response-or-network');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
  }
}
