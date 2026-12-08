import { decimalCeil } from '../catalog/catalog.mjs';
import { openRouterRequest } from './openrouter-http.mjs';
import { modelId } from '../catalog/metadata.mjs';

const identifier = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,180}$/.test(s);
const textBlocks = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.some((b) => b.type !== 'text' || typeof b.text !== 'string')) {
    throw new Error('text-only-context-required');
  }
  return content.map((b) => b.text).join('\n');
};

// Only the trial's fixed public system prompt, text messages, and local function tools.
// No Pi cwd/system metadata, reasoning signatures, images, server tools or arbitrary options.
export function serializeTextContext(context, publicSystemPrompt) {
  if (typeof publicSystemPrompt !== 'string' || !Array.isArray(context.messages) || context.messages.length > 40) {
    throw new Error('invalid-text-context');
  }
  const tools = (context.tools ?? []).map((tool) => {
    if (!identifier(tool.name) || typeof tool.description !== 'string' || !tool.parameters) throw new Error('invalid-tool');
    return { type: 'function', function: { name: tool.name, description: tool.description, parameters: structuredClone(tool.parameters) } };
  });
  const messages = [{ role: 'system', content: publicSystemPrompt }];
  for (const message of context.messages) {
    if (message.role === 'user') messages.push({ role: 'user', content: textBlocks(message.content) });
    else if (message.role === 'toolResult') {
      if (!identifier(message.toolCallId)) throw new Error('invalid-tool-result');
      messages.push({ role: 'tool', tool_call_id: message.toolCallId, content: textBlocks(message.content) });
    } else if (message.role === 'assistant') {
      if (!Array.isArray(message.content)) throw new Error('invalid-assistant');
      const calls = [];
      const texts = [];
      for (const block of message.content) {
        if (block.type === 'thinking') continue; // no cross-provider private reasoning/signatures
        if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
        else if (block.type === 'toolCall' && identifier(block.id) && tools.some((t) => t.function.name === block.name)
            && block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments)) {
          calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.arguments) } });
        } else throw new Error('unsupported-assistant-block');
      }
      messages.push({ role: 'assistant', content: texts.join('\n') || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else throw new Error('unsupported-message-role');
  }
  const serialized = structuredClone({ messages, tools });
  if (Buffer.byteLength(JSON.stringify(serialized), 'utf8') > 24000) throw new Error('public-context-too-large');
  return serialized;
}

export function buildChatRequest(candidate, task, serialized) {
  if (candidate.gateway !== 'openrouter' || candidate.synthetic || task.dataClass !== 'public'
      || task.reserveFullInputCapacity !== true || !candidate.upstreamName
      || !candidate.supportedParameters?.includes('max_tokens')
      || !candidate.supportedParameters?.includes('tools')
      || !/^[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)*$/i.test(candidate.upstream)
      || !Number.isSafeInteger(task.maxOutputTokens) || task.maxOutputTokens < 1 || task.maxOutputTokens > 2048) {
    throw new Error('unsupported-live-candidate');
  }
  modelId(candidate.requestModelId);
  if (candidate.requestModelId !== candidate.modelId || candidate.requestModelId.includes(':')) throw new Error('mutable-model-route');
  const price = candidate.pricing;
  const effort = candidate.inference?.reasoningEffort;
  if (effort && (!candidate.supportedParameters.includes('reasoning')
      || !candidate.reasoningOptions?.efforts?.includes(effort)
      || (effort === 'none' && candidate.reasoningOptions.mandatory))) throw new Error('unsupported-reasoning-policy');
  const temperature = candidate.inference?.temperature;
  if (temperature !== undefined && (!candidate.supportedParameters.includes('temperature')
      || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) throw Error('unsupported-temperature-policy');
  return {
    model: candidate.requestModelId, messages: structuredClone(serialized.messages), tools: structuredClone(serialized.tools),
    stream: false, max_tokens: task.maxOutputTokens,
    ...(effort ? { reasoning: { effort } } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    provider: {
      only: [candidate.upstream], order: [candidate.upstream], allow_fallbacks: false,
      require_parameters: true, data_collection: 'deny',
      max_price: { prompt: price.inputMicrosPerMillion / 1_000_000,
        completion: price.outputMicrosPerMillion / 1_000_000, request: price.requestFeeMicros / 1_000_000 },
    },
  };
}

export function parseChatReceipt(raw, candidate, task, toolNames) {
  if (!identifier(raw?.id) || !raw.usage || typeof raw.usage.cost !== 'number' || !Number.isFinite(raw.usage.cost)
      || raw.usage.cost < 0 || raw.usage.is_byok !== false) throw new Error('charge-unknown');
  // OR account cost, NOT upstream inference cost. Round up to one micro-USD.
  const actualCostMicros = decimalCeil(String(raw.usage.cost), 6);
  const receipt = { chargeKnown: true, actualCostMicros, receiptId: raw.id, ok: false, retryable: false, sideEffectsPossible: false };
  try {
    if (![candidate.modelId, candidate.catalogModelId].includes(raw.model) || raw.provider !== candidate.upstreamName
        || !Number.isSafeInteger(raw.usage.prompt_tokens) || raw.usage.prompt_tokens < 0
        || raw.usage.prompt_tokens > Math.min(candidate.contextWindow, candidate.maxInputTokens ?? candidate.contextWindow)
        || !Number.isSafeInteger(raw.usage.completion_tokens) || raw.usage.completion_tokens < 0
        || raw.usage.completion_tokens > task.maxOutputTokens
        || raw.choices?.length !== 1) throw new Error('receipt-mismatch');
    const choice = raw.choices[0];
    if (choice.finish_reason === 'length') return { ...receipt, rejection: 'output-limit' };
    if (!['stop', 'tool_calls'].includes(choice.finish_reason) || choice.message?.role !== 'assistant') throw new Error('unfinished-response');
    const content = [];
    if (typeof choice.message.content === 'string' && choice.message.content.length) content.push({ type: 'text', text: choice.message.content });
    const calls = choice.message.tool_calls ?? [];
    if (!Array.isArray(calls) || calls.length > 4) throw new Error('invalid-tool-calls');
    const seen = new Set();
    for (const call of calls) {
      if (!identifier(call.id) || seen.has(call.id) || call.type !== 'function' || !toolNames.includes(call.function?.name)) throw new Error('unknown-tool');
      seen.add(call.id);
      const args = JSON.parse(call.function.arguments);
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('invalid-tool-arguments');
      content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: args });
    }
    if (!content.length || (calls.length > 0) !== (choice.finish_reason === 'tool_calls')) throw new Error('empty-or-inconsistent-response');
    return { ...receipt, ok: true, value: { content, stopReason: calls.length ? 'toolUse' : 'stop',
      inputTokens: raw.usage.prompt_tokens, outputTokens: raw.usage.completion_tokens,
      actualCostMicros, receiptId: raw.id, modelId: candidate.modelId, upstream: candidate.upstream,
    } };
  } catch { return receipt; } // settle known charges even when content/identity is rejected
}

export function createOpenRouterTransport({ apiKey, serialized, fetchImpl, onReceipt = () => {} }) {
  const fixed = structuredClone(serialized);
  return async ({ candidate, task, requestId, signal }) => {
    const body = buildChatRequest(candidate, task, fixed);
    const raw = await openRouterRequest('/chat/completions', { apiKey, body, signal, fetchImpl, timeoutMs: 120000 });
    // Capture only a safe ID for later reconciliation, including malformed-cost responses.
    if (identifier(raw?.id)) await onReceipt({ requestId, receiptId: raw.id });
    return parseChatReceipt(raw, candidate, task, fixed.tools.map((t) => t.function.name));
  };
}
