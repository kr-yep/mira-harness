import { createAssistantMessageEventStream, createProvider, normalizeContext, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type Model, type Api } from '@earendil-works/pi-ai';
import { createHash } from 'node:crypto';
import { serializeTextContext, parseChatReceipt } from '../../providers/openrouter-transport.mjs';
import { OpenRouterError, openRouterRequest } from '../../providers/openrouter-http.mjs';
import { decimalCeil, priceUpperBound } from '../../catalog/catalog.mjs';
import { FreeQuota } from '../usage/free-quota.ts';
import { WorkAuthority } from '../main/work-authority.ts';
import type { AdmittedRequest, ChargeReceipt } from '../usage/durable-admission.ts';

export type FreeEndpoint = {
  modelId: string; canonicalId: string; upstream: string; upstreamName: string;
  contextWindow: number; maxTokens: number; pricing: Record<string, unknown>; observedAt: number;
};
export type PublicPacket = { messages: unknown[]; tools: unknown[] };

/** Host-created fixed free route. No arbitrary URLs, paid fallback, server tools, credentials in prompts or SDK retries. */
export function openRouterFreeRoute(config: {
  endpoint: FreeEndpoint; authority: WorkAuthority; quota: FreeQuota;
  credential: () => Promise<string>;
  /** Host must inspect every complete outbound packet, including tool outputs. Not a model-supplied public flag. */
  approvePublicPacket: (packet: PublicPacket, request: AdmittedRequest) => boolean;
  noteReceipt: (requestId: string, generationId: string) => void;
  diagnostic?: (event: { requestId: string; stage: string; code: string; httpStatus?: number }) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  const endpoint = structuredClone(config.endpoint);
  const now = config.now ?? Date.now;
  const receipts = new WeakMap<AssistantMessage, ChargeReceipt>();
  function validateEndpoint() {
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+:free$/i.test(endpoint.modelId) ||
        !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(endpoint.upstream) || !endpoint.upstreamName ||
        !Number.isSafeInteger(endpoint.contextWindow) || endpoint.contextWindow < 1 ||
        !Number.isSafeInteger(endpoint.maxTokens) || endpoint.maxTokens < 1 ||
        !Number.isSafeInteger(endpoint.observedAt) || endpoint.observedAt > now() || now() - endpoint.observedAt > 900_000) throw new Error('free-endpoint-invalid-or-stale');
    const prices = priceUpperBound(endpoint.pricing, new Date(endpoint.observedAt).toISOString(), 'openrouter-endpoint');
    if (prices.inputMicrosPerMillion || prices.outputMicrosPerMillion || prices.requestFeeMicros) throw new Error('free-endpoint-has-price');
  }
  validateEndpoint();
  const model: Model<Api> = { id: endpoint.modelId, name: endpoint.modelId, api: 'mira-openrouter-free', provider: 'mira-openrouter-free',
    baseUrl: 'https://openrouter.ai/api/v1', input: ['text'], reasoning: false,
    contextWindow: endpoint.contextWindow, maxTokens: Math.min(endpoint.maxTokens, 2048),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const provider = createProvider({ id: model.provider, models: [model],
    auth: { apiKey: { name: 'Host-managed Pi login', resolve: async () => ({ auth: {} }) } },
    api: { stream() { throw new Error('use-admitted-dispatch'); }, streamSimple() { throw new Error('use-admitted-dispatch'); } },
  });
  function failure(): AssistantMessage {
    return { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], stopReason: 'error',
      errorMessage: 'openrouter-request-not-completed', timestamp: now(), usage: { input: 0, output: 0, totalTokens: 0,
        cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  }
  function quote(requestModel: Model<Api>): number {
    validateEndpoint();
    if (requestModel.id !== model.id || requestModel.provider !== model.provider || requestModel.api !== model.api) throw new Error('free-model-mismatch');
    return 0;
  }
  function dispatch(request: AdmittedRequest) {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      let attempted = false;
      let verified: ChargeReceipt | undefined;
      let message = failure();
      let stage = 'packet';
      try {
        quote(request.model);
        const options = request.options;
        // Durable's sessionId is local bookkeeping here; it is deliberately not sent to OpenRouter.
        // pi 1.5 also forwards telemetry, attribution identity and the provider-request hook; none reaches OpenRouter,
        // and a hook may observe the final body but never replace it.
        const allowedOptions = new Set(['signal', 'maxTokens', 'maxRetries', 'deferred', 'sessionId', 'cacheRetention',
          'telemetry', 'identity', 'onPayload']);
        if (options.deferred || options.maxRetries !== 0 ||
            (options.cacheRetention !== undefined && options.cacheRetention !== 'none') ||
            Object.entries(options).some(([key, value]) => value !== undefined && !allowedOptions.has(key))) throw new Error('unsupported-free-options');
        const maxTokens = options.maxTokens ?? Math.min(1024, model.maxTokens);
        if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > model.maxTokens) throw new Error('invalid-output-limit');
        const transcript = normalizeContext(request.context);
        const packet = serializeTextContext({ messages: transcript.messages.filter(value => value.role !== 'system'),
          tools: getCurrentTools(transcript.messages) }, getCurrentSystemPrompt(transcript.messages)) as PublicPacket;
        // Only this detached packet reaches HTTP. A rejected packet causes zero outbound network calls.
        if (!config.approvePublicPacket(structuredClone(packet), request)) throw new Error('public-packet-not-approved');
        config.authority.assertCurrent(request.binding);
        stage = 'credential';
        const apiKey = await config.credential();
        const http = { apiKey, fetchImpl: config.fetchImpl, signal: options.signal };
        const startedAt = now();
        stage = 'quota';
        const status = await openRouterRequest('/key', http);
        const counter = status?.data?.free_model_daily_requests;
        if (!counter) throw new Error('free-quota-unavailable');
        config.quota.reserve(request.id, { startedAt, observedAt: now(), used: counter.used, limit: counter.limit, remaining: counter.remaining }, now());
        config.authority.assertCurrent(request.binding); options.signal?.throwIfAborted(); validateEndpoint();
        const body = { model: endpoint.modelId, messages: packet.messages, ...(packet.tools.length ? { tools: packet.tools } : {}),
          stream: false, max_tokens: maxTokens, provider: { only: [endpoint.upstream], allow_fallbacks: false,
            require_parameters: true, data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } } };
        if (options.onPayload) {
          const original = JSON.stringify(body), observed = structuredClone(body);
          const replaced = await options.onPayload(observed, structuredClone(model));
          if (JSON.stringify(observed) !== original || (replaced !== undefined && JSON.stringify(replaced) !== original))
            throw new Error('unsupported-free-options');
        }
        config.authority.assertCurrent(request.binding); options.signal?.throwIfAborted(); validateEndpoint();
        attempted = true;
        stage = 'inference';
        const raw = await openRouterRequest('/chat/completions', { ...http, body, timeoutMs: 90_000 });
        config.authority.recordProviderResponse(request.id, JSON.stringify(raw));
        if (!/^[a-zA-Z0-9_-]{1,180}$/.test(raw?.id ?? '')) throw new Error('generation-id-unavailable');
        config.noteReceipt(request.id, raw.id);
        stage = 'receipt';
        const receipt = await openRouterRequest(`/generation?id=${raw.id}`, http);
        if (receipt?.data?.id !== raw.id || receipt.data.is_byok !== false ||
            typeof receipt.data.total_cost !== 'number' || !Number.isFinite(receipt.data.total_cost) || receipt.data.total_cost < 0) throw new Error('generation-cost-unverified');
        verified = { actualCostMicros: decimalCeil(String(receipt.data.total_cost), 6), evidence: raw.id };
        config.quota.complete(request.id);
        stage = 'response';
        const parsed = parseChatReceipt(raw, { modelId: endpoint.modelId, catalogModelId: endpoint.canonicalId,
          upstreamName: endpoint.upstreamName, contextWindow: endpoint.contextWindow, upstream: endpoint.upstream },
        { maxOutputTokens: maxTokens }, getCurrentTools(transcript.messages).map(tool => tool.name));
        if (!parsed.ok || !('value' in parsed) || parsed.actualCostMicros !== verified.actualCostMicros || verified.actualCostMicros !== 0) throw new Error('free-response-rejected');
        // parseChatReceipt validates these text/tool blocks at the JS boundary.
        const content = (parsed.value.content as AssistantMessage['content']).map((block, index) => block.type === 'toolCall'
          ? { ...block, id: `call_${createHash('sha256').update(request.id).digest('hex').slice(0, 32)}_${index}` } : block);
        message = { role: 'assistant', content, stopReason: parsed.value.stopReason === 'toolUse' ? 'toolUse' : 'stop', api: model.api,
          provider: model.provider, model: model.id, responseId: raw.id, timestamp: now(),
          usage: { input: parsed.value.inputTokens, output: parsed.value.outputTokens,
            totalTokens: parsed.value.inputTokens + parsed.value.outputTokens, cacheRead: 0, cacheWrite: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      } catch (error) {
        // Preserve actionable categories, never raw exceptions, response bodies or credential envelopes.
        const code = error instanceof OpenRouterError ? error.code : 'local-check-failed';
        const httpStatus = error instanceof OpenRouterError && Number.isInteger(error.status) ? error.status : undefined;
        try { config.diagnostic?.({ requestId: request.id, stage, code, ...(httpStatus ? { httpStatus } : {}) }); } catch { /* diagnostic failure cannot lose accounting */ }
        // Only a proven pre-transport rejection establishes zero cost without a provider receipt.
        if (!attempted) verified = { actualCostMicros: 0, evidence: `not-sent:${request.id}` };
      }
      if (verified) receipts.set(message, verified);
      if (message.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: message });
      else { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }); }
      stream.end(message);
    })();
    return stream;
  }
  return { model, provider, quote, dispatch, receipt: (message: AssistantMessage) => receipts.get(message) };
}
