import * as zlib from 'node:zlib';

// Offline capability observation, NOT an authenticated transport or a grant.
// Do not add an execute fallback here: unresolved subscription billing stays blocked.
export const CODEX_TRIAL_LIMITS = Object.freeze({ provider: 'openai-codex', maxCalls: 3,
  outputTargetTokens: 2048, outputControl: 'soft-target', subscriptionOnly: true });
const URL = 'https://chatgpt.com/backend-api/codex/responses';

export async function inspectCodexTrialWire(send) {
  const maxOutputTokens = CODEX_TRIAL_LIMITS.outputTargetTokens;
  // A deliberately invalid, locally constructed token: never read auth.json,
  // resolve credentials, refresh OAuth, or copy the user's active conversation.
  const token = `offline.${Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-offline-only' },
  })).toString('base64')}.not-a-signature`;
  const model = { id: 'synthetic-offline-probe', name: 'Offline probe, not a model result',
    api: 'openai-codex-responses', provider: 'openai-codex', baseUrl: 'https://chatgpt.com/backend-api',
    input: ['text'], reasoning: false, contextWindow: 8192, maxTokens: maxOutputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  let payload, interceptedHttpCalls = 0, officialRequest = false, failed = false;
  const stream = send(model, { systemPrompt: 'Synthetic offline transport probe only.',
    messages: [{ role: 'user', content: 'Do not execute anything.', timestamp: 0 }] }, {
    apiKey: token, maxTokens: maxOutputTokens, transport: 'sse', maxRetries: 0,
    serviceTier: 'default', toolChoice: 'none',
    signal: AbortSignal.timeout(3000), timeoutMs: 2000, cacheRetention: 'none',
    fetch: async (url, options) => {
      interceptedHttpCalls++;
      officialRequest = url === URL && options?.method === 'POST';
      try {
        const body = new Headers(options?.headers).get('content-encoding') === 'zstd'
          ? zlib.zstdDecompressSync(options.body) : options.body;
        payload = JSON.parse(typeof body === 'string' ? body : Buffer.from(body).toString('utf8'));
      } catch { payload = undefined; }
      // No forwarding, retries, redirects, or raw error/credential logging.
      // A retryable response exercises maxRetries:0 in the real adapter.
      return new Response('{"error":{"message":"synthetic-offline-stop"}}', { status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' } });
    },
  });
  try { for await (const event of stream) if (event.type === 'error') failed = true; }
  catch { failed = true; }
  const bodyDecoded = payload !== null && typeof payload === 'object' && !Array.isArray(payload);
  const rawLimit = payload?.max_output_tokens ?? payload?.max_completion_tokens ?? payload?.max_tokens;
  const encoded = Number.isSafeInteger(rawLimit) && rawLimit > 0 ? rawLimit : null;
  const reachedEncoder = interceptedHttpCalls === 1 && officialRequest && failed && bodyDecoded;
  const reasons = [];
  if (!reachedEncoder) reasons.push('offline-probe-incomplete');
  // The user accepted a soft target for OpenAI only. A missing hard cap is
  // still reported, but is no longer a blocker for this narrowly scoped trial.
  const warnings = encoded !== maxOutputTokens ? ['output-target-not-a-server-limit'] : [];
  // An OAuth provider's subscription label, a zero price, or remaining quota
  // is NOT a server guarantee against credit/paid fallback. This probe cannot
  // verify one and never promotes wire presence alone to enforcement evidence.
  reasons.push('subscription-only-billing-unverified');
  return {
    kind: 'codex-trial-offline-preflight', ready: false, reasons, warnings,
    limits: CODEX_TRIAL_LIMITS, requestedMaxOutputTokens: maxOutputTokens,
    encodedMaxOutputTokens: encoded, interceptedHttpCalls, officialRequest, bodyDecoded,
    standardTierEncoded: payload?.service_tier === 'default',
    encodedToolChoice: payload?.tool_choice === 'none' ? 'none' : null,
    toolsOmitted: bodyDecoded && !Object.hasOwn(payload, 'tools'),
    storeDisabled: payload?.store === false, retryableResponseStatus: 429,
    serverOutputLimitVerified: false, subscriptionOnlyBillingVerified: false,
    liveInferenceCalls: 0, credentialsRead: false, credentialsModified: false,
    publicBudgetTouched: false, trialCallsConsumed: 0,
  };
}
