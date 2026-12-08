import { createRequire } from 'node:module';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { loadPiSDK } from './pi-sdk.mjs';

export async function loadPiDependencies() {
  process.env.PI_TELEMETRY = '0';
  const { root, sdk } = await loadPiSDK();
  const require = createRequire(join(root, 'package.json'));
  const { Type } = await import(pathToFileURL(require.resolve('typebox')).href);
  const aiEntry = require.resolve.paths('@earendil-works/pi-ai')
    .map((p) => join(p, '@earendil-works/pi-ai/dist/index.js')).find(existsSync);
  if (!aiEntry) throw new Error('pi-ai-unavailable');
  return { sdk, Type, ai: await import(pathToFileURL(aiEntry).href) };
}

export function stepStream(createStream, model, next, context, signal) {
  const stream = createStream();
  const output = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
    content: [], timestamp: Date.now(), stopReason: 'stop', usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } };
  void (async () => {
    try {
      const value = await next(context, signal);
      output.content = value.content; output.stopReason = value.stopReason;
      output.usage.input = value.inputTokens; output.usage.output = value.outputTokens;
      output.usage.totalTokens = value.inputTokens + value.outputTokens;
      if (value.actualCostMicros === null) {
        if (value.accounting?.resource !== 'included-subscription-only' || value.accounting.monetaryReceiptAvailable !== false
            || value.accounting.countedCalls !== 1) throw Error('controlled-accounting-unavailable');
        // The SDK requires numeric cost metadata. Zero here is a placeholder,
        // never a Mira monetary receipt; preserve the explicit resource record.
        output.usage.cost.total = 0;
        output.miraAccounting = structuredClone(value.accounting);
      } else output.usage.cost.total = value.actualCostMicros / 1_000_000;
      stream.push({ type: 'start', partial: output });
      for (const [contentIndex, block] of output.content.entries()) {
        if (block.type === 'toolCall') {
          stream.push({ type: 'toolcall_start', contentIndex, partial: output });
          stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: output });
        } else {
          stream.push({ type: 'text_start', contentIndex, partial: output });
          stream.push({ type: 'text_delta', contentIndex, delta: block.text, partial: output });
          stream.push({ type: 'text_end', contentIndex, content: block.text, partial: output });
        }
      }
      stream.push({ type: 'done', reason: output.stopReason, message: output });
    } catch {
      output.content = []; // Never expose tool calls from an inadmissible result.
      output.stopReason = signal?.aborted ? 'aborted' : 'error';
      output.errorMessage = 'Controlled runtime stopped. Inspect job status and budget; no automatic retry.';
      stream.push({ type: 'error', reason: output.stopReason, error: output });
    } finally { stream.end(); }
  })();
  return stream;
}

// Additional guard over the SDK's public paid entry points, including compaction
// helpers. No model fallback may silently escape the controlled provider.
export function guardRuntime(runtime, provider) {
  const paid = new Set(['stream', 'complete', 'streamSimple', 'completeSimple', 'streamDeferred', 'fetchDeferred', 'cancelDeferred']);
  return new Proxy(runtime, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    if (!paid.has(key)) return value.bind(target);
    return (model, ...args) => {
      if (model?.provider !== provider || model?.id !== 'automatic') throw new Error('unmanaged-model-call-denied');
      // Deferred requests are not a supported charge path in this MVP.
      if (String(key).includes('Deferred')) throw new Error('deferred-call-denied');
      return value.call(target, model, ...args);
    };
  } });
}

export async function createControlledSession({ dependencies, directory, tools, systemPrompt, maxOutputTokens, next }) {
  const { sdk, ai } = dependencies;
  const provider = 'personal-runtime-workspace';
  const agentDir = join(directory, 'agent'); await mkdir(agentDir, { recursive: true });
  const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new sdk.DefaultResourceLoader({ cwd: directory, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt, appendSystemPrompt: [],
  });
  await resourceLoader.reload();
  const runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
    modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerProvider(provider, { apiKey: 'controlled-placeholder', baseUrl: 'https://controlled.invalid', api: 'personal-runtime-workspace-api',
    models: [{ id: 'automatic', name: 'Automatic public workspace', reasoning: false, input: ['text'], contextWindow: 32768,
      maxTokens: maxOutputTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple: (model, context, options) => stepStream(ai.createAssistantMessageEventStream, model, async (received, signal) => {
      // Current Pi carries system sections and tool deltas in the transcript.
      // This closed session owns a fixed prompt/tools contract; do not forward
      // SDK cwd metadata, silently discard new instructions, or lose its tools.
      if (received.messages.some(message => message.role === 'system')) {
        const sections = { preamble: systemPrompt, cwd: `<cwd>\n${directory.replaceAll('\\', '/')}\n</cwd>` };
        for (const message of received.messages) if (message.role === 'system') {
          if (message.content !== '' || Object.entries(message.sections ?? {}).some(([key, value]) =>
            !Object.hasOwn(sections, key) || value !== sections[key])) throw Error('controlled-system-context-changed');
        }
        const expected = tools.map(({name,description,parameters}) => ({name,description,parameters}));
        const actual = ai.getCurrentTools(received.messages);
        if (!isDeepStrictEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected))))
          throw Error('controlled-tools-context-changed');
        received = { ...received, systemPrompt, tools: actual,
          messages: received.messages.filter(message => message.role !== 'system') };
      }
      return next(received, signal);
    }, context, options?.signal),
  });
  const model = runtime.getModel(provider, 'automatic');
  if (!model) throw new Error('controlled-provider-unavailable');
  const { session } = await sdk.createAgentSession({ cwd: directory, agentDir, model, modelRuntime: guardRuntime(runtime, provider),
    thinkingLevel: 'off', settingsManager, resourceLoader, sessionManager: sdk.SessionManager.inMemory(directory),
    tools: tools.map((t) => t.name), customTools: tools,
  });
  if (session.model?.provider !== provider || session.model.id !== 'automatic') {
    session.dispose(); throw new Error('controlled-provider-unavailable');
  }
  return session;
}
