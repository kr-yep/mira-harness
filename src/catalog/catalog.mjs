import { amount, sumAmounts } from '../usage/money.mjs';
import { AA_ATTRIBUTION, MODELS_URL, endpointsUrl, fetchMetadata, modelId } from './metadata.mjs';

const isText = (s) => typeof s === 'string' && s.length > 0 && s.length <= 300 && !/[\u0000-\u001f\u007f]/.test(s);
const positiveInteger = (n) => Number.isSafeInteger(n) && n > 0;
const score = (n) => Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;

// Decimal USD strings -> scaled integers, ceil. Never pass token prices through parseFloat.
export function decimalCeil(value, scale) {
  if (typeof value !== 'string' || value.length > 100 || !Number.isInteger(scale) || scale < 0 || scale > 12) {
    throw new TypeError('invalid decimal');
  }
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,2}))?$/i.exec(value);
  if (!match) throw new TypeError('invalid decimal');
  const fractional = match[2] ?? '';
  const exponent = Number(match[3] ?? 0) + scale - fractional.length;
  if (Math.abs(exponent) > 120) throw new RangeError('decimal exponent out of range');
  const digits = BigInt(match[1] + fractional);
  const divisor = exponent < 0 ? 10n ** BigInt(-exponent) : 1n;
  const result = exponent >= 0 ? digits * 10n ** BigInt(exponent) : (digits + divisor - 1n) / divisor;
  if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('decimal overflow');
  return Number(result);
}

const INPUT_FIELDS = ['prompt', 'input_cache_read', 'input_cache_write', 'input_cache_write_1h'];
const OUTPUT_FIELDS = ['completion', 'internal_reasoning'];
const NON_TEXT_FIELDS = ['image', 'image_output', 'image_token', 'audio', 'audio_output', 'input_audio_cache', 'web_search'];
const CONDITIONS = ['min_prompt_tokens', 'utc_start', 'utc_end', 'utc_days'];

export function priceUpperBound(raw, observedAt, source) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('missing pricing');
  const allowed = new Set([...INPUT_FIELDS, ...OUTPUT_FIELDS, ...NON_TEXT_FIELDS, 'request', 'discount', 'overrides']);
  if (Object.keys(raw).some((key) => !allowed.has(key))) throw new TypeError('unsupported pricing field');
  if (raw.overrides !== undefined && !Array.isArray(raw.overrides)) throw new TypeError('invalid pricing overrides');
  // Prompt/completion are mandatory. An absent optional request fee is zero per endpoint schema.
  decimalCeil(raw.prompt, 12); decimalCeil(raw.completion, 12);
  const versions = [raw, ...(raw.overrides ?? [])];
  for (const override of versions.slice(1)) {
    if (!override || typeof override !== 'object' || Array.isArray(override)
        || Object.keys(override).some((key) => !allowed.has(key) && !CONDITIONS.includes(key))
        || 'overrides' in override) throw new TypeError('unsupported pricing override');
  }
  for (const version of versions) {
    if (version.discount !== undefined && (!Number.isFinite(version.discount) || version.discount < 0 || version.discount > 1)) {
      throw new TypeError('invalid discount');
    }
  }
  const maximum = (fields, scale) => Math.max(0, ...versions.flatMap((p) => fields
    .filter((key) => p[key] !== undefined).map((key) => decimalCeil(p[key], scale))));
  // Conservative bound: ignore discounts and take worst tier/time-window prices.
  // Include cache-write surcharges and separately priced reasoning rather than assume they are free.
  const input = sumAmounts(maximum(['prompt', 'input_cache_read'], 12), maximum(['input_cache_write', 'input_cache_write_1h'], 12));
  const output = sumAmounts(maximum(['completion'], 12), maximum(['internal_reasoning'], 12));
  return {
    kind: 'flat-token', inputMicrosPerMillion: input, outputMicrosPerMillion: output,
    requestFeeMicros: maximum(['request'], 6), observedAt, source,
    boundMethod: 'conservative-max-tiers-plus-cache-write-and-reasoning',
    scope: 'text-only-no-server-tools',
  };
}

export function normalizeModels(payload, fetchedAt) {
  if (!Array.isArray(payload?.data)) throw new TypeError('invalid model catalog');
  if (!Number.isFinite(Date.parse(fetchedAt))) throw new TypeError('invalid timestamp');
  const models = [];
  const seen = new Set();
  for (const raw of payload.data) {
    try {
      modelId(raw.id); modelId(raw.canonical_slug);
      if (seen.has(raw.id)) throw new Error('duplicate');
      seen.add(raw.id);
      // No hidden upstream model router, variants, or mutable latest aliases in this initial pool.
      if (raw.id.startsWith('openrouter/') || raw.alias_target || raw.id.includes(':')
          || /latest|preview/.test(raw.id) || !raw.architecture?.output_modalities?.includes('text')) continue;
      let pricing = null;
      try { pricing = priceUpperBound(raw.pricing, fetchedAt, MODELS_URL); } catch { /* fail closed later */ }
      const aa = raw.benchmarks?.artificial_analysis;
      models.push({
        id: raw.id, canonicalId: raw.canonical_slug,
        name: isText(raw.name) ? raw.name : raw.id,
        contextWindow: positiveInteger(raw.context_length) ? raw.context_length : null,
        maxOutputTokens: positiveInteger(raw.top_provider?.max_completion_tokens) ? raw.top_provider.max_completion_tokens : null,
        capabilities: raw.supported_parameters?.includes('tools') ? ['tools'] : [],
        reasoningOptions: raw.reasoning && typeof raw.reasoning === 'object' ? {
          mandatory: raw.reasoning.mandatory === true,
          efforts: Array.isArray(raw.reasoning.supported_efforts) ? raw.reasoning.supported_efforts
            .filter((s) => ['max','xhigh','high','medium','low','minimal','none'].includes(s)) : [],
        } : null,
        inputModalities: ['text'].filter((m) => raw.architecture?.input_modalities?.includes(m)),
        quality: score(aa?.coding_index) === null ? null : {
          modelId: raw.canonical_slug, taskType: 'coding', score: score(aa.coding_index),
          source: 'artificial-analysis-via-openrouter-models', observedAt: fetchedAt,
          evaluatedAt: null, timestampMeaning: 'retrieved-not-evaluated',
          metric: 'artificial_analysis_coding_index', attribution: AA_ATTRIBUTION,
          evidenceScope: 'model-prior-not-endpoint',
        },
        generalQuality: score(aa?.intelligence_index) === null ? null : {
          modelId: raw.canonical_slug, taskType: 'general', score: score(aa.intelligence_index),
          source: 'artificial-analysis-via-openrouter-models', observedAt: fetchedAt,
          evaluatedAt: null, timestampMeaning: 'retrieved-not-evaluated',
          metric: 'artificial_analysis_intelligence_index', attribution: AA_ATTRIBUTION,
          evidenceScope: 'general-model-prior-not-document-quality-or-endpoint',
        },
        pricing,
      });
    } catch { /* omit malformed identity; do not print arbitrary remote data */ }
  }
  if (!models.length) throw new TypeError('no valid models in catalog');
  return models;
}

// Small automatic pool: two top-scoring models and two lower-price alternatives
// within ten index points of the best. Catalog pricing is used ONLY for discovery.
export function shortlist(models, { taskType = 'coding' } = {}) {
  if (!['coding', 'general'].includes(taskType)) throw new Error('unsupported-catalog-task-type');
  const quality = (m) => taskType === 'general' ? m.generalQuality : m.quality;
  const eligible = models.filter((m) => quality(m) && m.pricing && m.capabilities.includes('tools')
    && m.inputModalities.includes('text') && m.contextWindow && m.maxOutputTokens);
  eligible.sort((a, b) => quality(b).score - quality(a).score || a.id.localeCompare(b.id));
  if (!eligible.length) return [];
  const comparable = eligible.filter((m) => quality(m).score >= quality(eligible[0]).score - 10);
  const cheaper = [...comparable].sort((a, b) =>
    (a.pricing.inputMicrosPerMillion + a.pricing.outputMicrosPerMillion)
    - (b.pricing.inputMicrosPerMillion + b.pricing.outputMicrosPerMillion) || a.id.localeCompare(b.id));
  return [...new Map([...eligible.slice(0, 2), ...cheaper.slice(0, 2)].map((m) => [m.id, m])).values()];
}

export function normalizeEndpoints(payload, model, fetchedAt) {
  if (payload?.data?.id !== model.id || !Array.isArray(payload.data.endpoints)) {
    throw new TypeError('endpoint/model identity mismatch');
  }
  const candidates = [];
  const seen = new Set();
  for (const ep of payload.data.endpoints) {
    if (ep.model_id !== model.id || !isText(ep.tag) || !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(ep.tag)) continue;
    if (seen.has(ep.tag)) throw new TypeError('ambiguous endpoint tag');
    seen.add(ep.tag);
    let pricing = null;
    try { pricing = priceUpperBound(ep.pricing, fetchedAt, endpointsUrl(model.canonicalId)); } catch { /* unknown */ }
    const context = [ep.context_length, model.contextWindow].filter(positiveInteger);
    const output = [ep.max_completion_tokens, model.maxOutputTokens].filter(positiveInteger);
    candidates.push({
      id: `openrouter/${model.canonicalId}@${ep.tag}`,
      modelId: model.canonicalId, requestModelId: model.canonicalId, catalogModelId: model.id,
      gateway: 'openrouter', upstream: ep.tag,
      upstreamName: isText(ep.provider_name) ? ep.provider_name : null,
      supportedParameters: Array.isArray(ep.supported_parameters) ? ep.supported_parameters.filter(isText) : [],
      reasoningOptions: model.reasoningOptions ?? null,
      quantization: isText(ep.quantization) ? ep.quantization : 'unknown',
      routingScope: ep.tag.includes('/') ? 'specific-variant' : 'base-provider-group',
      // Public metadata is not the account's authentication or quota status.
      available: ep.status === 0, availabilityScope: 'catalog-status-not-account-verified',
      dataClasses: [], // Must be granted by user-owned policy, never by the provider catalog.
      capabilities: ep.supported_parameters?.includes('tools') && ep.supports_tool_choice?.auto === true ? ['tools'] : [],
      contextWindow: positiveInteger(ep.context_length) && context.length ? Math.min(...context) : 0,
      maxOutputTokens: positiveInteger(ep.max_completion_tokens) && output.length ? Math.min(...output) : 0,
      maxInputTokens: positiveInteger(ep.max_prompt_tokens) ? ep.max_prompt_tokens : (positiveInteger(ep.context_length) ? ep.context_length : 0),
      quality: model.quality, generalQuality: model.generalQuality ?? null, pricing, synthetic: false,
      warnings: ['Endpoint quality unverified; benchmark is a model-level prior.',
        ...(ep.tag.includes('/') ? [] : ['Base tag can route to regional variants; this is not an exact-region pin.'])],
    });
  }
  return candidates;
}

export async function refreshCatalog({ fetchImpl, signal, now = () => new Date().toISOString(), taskType = 'coding' } = {}) {
  if (!['coding', 'general'].includes(taskType)) throw new Error('unsupported-catalog-task-type');
  const fetchedAt = now();
  const models = normalizeModels(await fetchMetadata(MODELS_URL, { fetchImpl, signal }), fetchedAt);
  const pool = shortlist(models, { taskType });
  const quality = (m) => taskType === 'general' ? m.generalQuality : m.quality;
  const candidates = [];
  const diagnostics = [];
  for (const model of pool) {
    signal?.throwIfAborted();
    try {
      const payload = await fetchMetadata(endpointsUrl(model.canonicalId), { fetchImpl, signal });
      candidates.push(...normalizeEndpoints(payload, model, now()));
    } catch (error) {
      signal?.throwIfAborted();
      diagnostics.push({ modelId: model.id, reason: error?.code ?? 'endpoint-schema-invalid' });
    }
  }
  return {
    schemaVersion: 1, source: MODELS_URL, fetchedAt, attribution: AA_ATTRIBUTION,
    qualityTaskType: taskType, modelCount: models.length, evaluatedModels: models.filter((m) => quality(m)).length,
    shortlist: pool.map((m) => ({ id: m.id, canonicalId: m.canonicalId, score: quality(m).score })),
    candidates, diagnostics,
    liveReady: false,
  };
}

export function validateCatalog(catalog) {
  if (catalog?.schemaVersion !== 1 || catalog.source !== MODELS_URL
      || !Number.isFinite(Date.parse(catalog.fetchedAt)) || !Array.isArray(catalog.candidates)
      || catalog.candidates.length > 500 || catalog.liveReady !== false) throw new TypeError('invalid catalog cache');
  for (const candidate of catalog.candidates) {
    modelId(candidate.modelId);
    if (candidate.gateway !== 'openrouter' || candidate.synthetic !== false
        || !Array.isArray(candidate.dataClasses) || candidate.dataClasses.length !== 0) {
      throw new TypeError('catalog must not grant trust');
    }
    if (candidate.pricing) {
      amount(candidate.pricing.inputMicrosPerMillion);
      amount(candidate.pricing.outputMicrosPerMillion);
      amount(candidate.pricing.requestFeeMicros);
    }
  }
  return catalog;
}
