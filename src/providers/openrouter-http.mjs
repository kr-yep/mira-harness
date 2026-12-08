const BASE = 'https://openrouter.ai/api/v1';
export class OpenRouterError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

// Deliberately no generic URL option, redirects, auth forwarding, SDK retries, or body logs.
/** @param {string} path
 * @param {{apiKey?: string, body?: object, signal?: AbortSignal, fetchImpl?: typeof fetch, timeoutMs?: number, maxBytes?: number, offline?: boolean}} options */
export async function openRouterRequest(path, { apiKey, body, signal, fetchImpl = globalThis.fetch,
  timeoutMs = 30000, maxBytes = 512 * 1024,
  offline = ['1', 'true'].includes(process.env.PI_OFFLINE?.toLowerCase()),
} = {}) {
  if (offline) throw new OpenRouterError('offline');
  if (!(['/key', '/credits'].includes(path) && body === undefined)
      && !(path === '/chat/completions' && body && typeof body === 'object')
      && !(/^\/generation\?id=[a-zA-Z0-9_-]{1,180}$/.test(path) && body === undefined)) {
    throw new OpenRouterError('request-not-allowed');
  }
  if (typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey)
      || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1
      || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new OpenRouterError('invalid-request-options');
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const combined = AbortSignal.any([deadline.signal, ...(signal ? [signal] : [])]);
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(new OpenRouterError('aborted-or-timeout'));
    combined.addEventListener('abort', onAbort, { once: true });
    if (combined.aborted) onAbort();
  });
  const request = (async () => {
    combined.throwIfAborted();
    const response = await fetchImpl(`${BASE}${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', signal: combined,
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OpenRouterError('http-error', response.status);
    }
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')
        || Number(response.headers.get('content-length')) > maxBytes || !response.body) {
      await response.body?.cancel();
      throw new OpenRouterError('invalid-response-envelope');
    }
    const reader = response.body.getReader();
    const chunks = [];
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel();
          throw new OpenRouterError('response-too-large');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  })();
  try {
    return await Promise.race([request, aborted]);
  } catch (error) {
    if (error instanceof OpenRouterError) throw error;
    throw new OpenRouterError(combined.aborted ? 'aborted-or-timeout' : 'invalid-response-or-network');
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', onAbort);
  }
}

export async function checkOpenRouterKey(options) {
  const { data } = await openRouterRequest('/key', options);
  const nonnegative = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!data || !(data.limit_remaining === null || nonnegative(data.limit_remaining))) {
    throw new OpenRouterError('invalid-key-status');
  }
  // Explicit allowlist: never return label, hash, credentials, or the arbitrary server body.
  return {
    authenticated: true,
    keyLimitUsd: nonnegative(data.limit) ? data.limit : null,
    keyRemainingUsd: data.limit_remaining,
    keyReset: ['daily', 'weekly', 'monthly'].includes(data.limit_reset) ? data.limit_reset : null,
    includesByokInLimit: data.include_byok_in_limit === true,
    managementKey: data.is_management_key === true,
    balanceVerified: false, // /key reports KEY allowance, not purchased account credits.
  };
}
