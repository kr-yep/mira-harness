import { createHash, randomUUID } from 'node:crypto';
import { createAssistantMessageEventStream, type AssistantMessageEventStream, type Api, type AssistantMessage, type Models, type Model, type Context as ModelContext, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AnyTask, PhaseHandler, Task, RegistryReader, RegistrySnapshot } from '@earendil-works/pi-durable';
import { BudgetLedger } from '../../usage/budget.mjs';
import { WorkAuthority, type Binding } from '../main/work-authority.ts';
import { MONTHLY_SPEND_CEILING_MICROS } from './openrouter-budget.ts';

export type ChargeReceipt = { actualCostMicros: number; evidence: string };
export type AdmittedRequest = { id: string; binding: Binding; model: Model<Api>; context: ModelContext; options: SimpleStreamOptions };
export type AdmissionOptions = {
  /** Stable namespace for one Durable database; preserve across reopen, unique across databases. */
  runtimeId: string;
  authority: WorkAuthority;
  ledger: BudgetLedger;
  period: () => string;
  /** Host-certified bound covering this precise model, context and settings; throws if unknown. */
  quote: (model: Model<Api>, context: ModelContext, options: SimpleStreamOptions) => number;
  /** Return only verified billing evidence. Usage cost estimates alone do not qualify. */
  receipt: (message: AssistantMessage) => ChargeReceipt | undefined;
  /** Optional host transport; receives the durable ID only after monetary admission. */
  dispatch?: (request: AdmittedRequest) => AssistantMessageEventStream;
};

type Checkpoint = { phase: string; attempt?: number };
type Phase = PhaseHandler<JsonValue, Checkpoint, Checkpoint, JsonValue, object>;
type ErasedTask = Task<JsonValue, Checkpoint, JsonValue, object>;

function fingerprint(model: Model<Api>, context: ModelContext, options: SimpleStreamOptions): string {
  const { signal: _signal, ...rest } = options;
  // Durable rehydrates JSON with potentially different object key order. Array/message order remains significant.
  const canonical = JSON.stringify([model, context, rest], (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Guard every built-in phase through the public RegistryReader boundary, without editing node_modules. */
export function admissionRegistry(source: RegistryReader, policy: AdmissionOptions): RegistryReader {
  return modelBoundaryRegistry(source, policy.runtimeId, policy.authority,
    (models, conversation, nextId) => guardedModels(models, policy, conversation, nextId));
}

/** Shared execution boundary for independent monetary and subscription accounting. */
export function modelBoundaryRegistry(source: RegistryReader, runtimeId: string, authority: WorkAuthority,
  wrapModels: (models: Models, conversation: string, nextId: () => string) => Models,
  beforeAction: () => void = () => {}, beforeTool: (name:string) => void = () => {}): RegistryReader {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(runtimeId)) throw new Error('invalid-runtime-id');
  const snapshots = new WeakMap<RegistrySnapshot, RegistrySnapshot>();
  const tasks = new WeakMap<AnyTask, AnyTask>();
  const bases: Bases = new WeakMap();
  function wrapTask(task: AnyTask): AnyTask {
    const existing = tasks.get(task);
    if (existing) return existing;
    // The registry intentionally erases task generics; restore only the shared phase contract here.
    const definition = (task as ErasedTask).definition;
    const phases: Record<string, Phase> = {};
    for (const [phase, handler] of Object.entries(definition.phases)) {
      if (typeof handler !== 'function') throw new Error('unsupported-task-phase');
      phases[phase] = async (record, runtime, context) => {
        beforeAction();
        // No name-based hook opt-out can remove this binding check.
        const conversation = `${runtimeId}:${runtime.conversationId}`;
        authority.current(conversation);
        let ordinal = 0;
        const checkpoint = record.state.checkpoint;
        const attempt = 'attempt' in checkpoint ? checkpoint.attempt : 0;
        guardInPlace(bases, runtime, 'models', base => wrapModels(base() as Models, conversation,
          () => `${runtimeId}:${record.id}:${phase}:${attempt}:${ordinal++}`));
        type AgentFn = typeof runtime.agent;
        guardInPlace(bases, runtime, 'agent', base => async (...args: Parameters<AgentFn>) => {
          const agent = await (base() as AgentFn)(...args);
          return { ...agent, tools: agent.tools.map(tool => ({ ...tool,
            execute: async (...toolArgs: Parameters<typeof tool.execute>) => {
              beforeAction();
              authority.current(conversation);
              beforeTool(tool.name);
              return tool.execute(...toolArgs);
            },
          })) };
        });
        await handler(record, runtime, context);
      };
    }
    const wrapped: AnyTask = { definition: { ...task.definition, phases,
      // Abort cleanup must remain possible after a work is cancelled; model operations stay closed.
      abort: ((record, runtime, context) => {
        guardInPlace(bases, runtime, 'models', base => wrapModels(base() as Models, `${runtimeId}:${runtime.conversationId}`,
          () => { throw new Error('model-call-during-abort'); }));
        return definition.abort(record, runtime, context);
      }) satisfies ErasedTask['definition']['abort'],
    } };
    tasks.set(task, wrapped);
    return wrapped;
  }
  return {
    subscribe: listener => source.subscribe(listener),
    snapshot() {
      const snapshot = source.snapshot();
      const cached = snapshots.get(snapshot);
      if (cached) return cached;
      const wrapped: RegistrySnapshot = {
        installed: () => snapshot.installed(), extension: name => snapshot.extension(name),
        tools: () => snapshot.tools(), sections: () => snapshot.sections(),
        tasks: () => snapshot.tasks().map(wrapTask),
        task: name => { const task = snapshot.task(name); return task && wrapTask(task); },
      };
      snapshots.set(snapshot, wrapped);
      return wrapped;
    },
  };
}

/**
 * Replace one property of a phase's runtime on the object itself. Pi Durable (1.7.0) keeps per-invocation state, such as
 * the provider session IDs, in WeakMaps keyed by the runtime object, so a wrapper object (a Proxy) loses that state and
 * the model request fails. Each invocation gets its own runtime object, so changing it does not reach other invocations.
 */
type Bases = WeakMap<object, Map<string, () => unknown>>;
function guardInPlace(bases: Bases, runtime: object, property: string, make: (base: () => unknown) => unknown): void {
  // One runtime object can serve several phases of the same invocation: wrap Pi's own property every time, never the
  // guard an earlier phase installed (that would send each model request through the journal twice).
  let known = bases.get(runtime);
  if (!known) bases.set(runtime, known = new Map());
  let base = known.get(property);
  if (!base) {
    const own = Object.getOwnPropertyDescriptor(runtime, property);
    base = () => own ? (own.get ? own.get.call(runtime) : own.value) : Reflect.get(Object.getPrototypeOf(runtime) ?? {}, property, runtime);
    known.set(property, base);
  }
  const original = base;
  Object.defineProperty(runtime, property, { configurable: true, enumerable: true, get: () => make(original) });
}

function guardedModels(models: Models, policy: AdmissionOptions, conversation: string, nextId: () => string): Models {
  function stream(model: Model<Api>, context: ModelContext, supplied?: SimpleStreamOptions): AssistantMessageEventStream {
    const binding = policy.authority.current(conversation);
    supplied?.signal?.throwIfAborted();
    // This slice admits one transport request at a time, not SDK retries or deferred jobs.
    if (supplied?.deferred) throw new Error('deferred-not-admitted');
    const options = { ...supplied, maxRetries: 0, deferred: false };
    const id = nextId();
    const hash = fingerprint(model, context, options);
    const previous = policy.authority.request(id, hash);
    const unsent = policy.authority.notDispatched(id, hash);
    if (unsent) {
      settleNotDispatched(policy.ledger, id, unsent);
      throw new Error('request-not-dispatched');
    }
    if (previous?.response) {
      const saved = JSON.parse(previous.response) as { message: AssistantMessage; receipt?: ChargeReceipt };
      if (saved.receipt) policy.ledger.settle(id, saved.receipt);
      return responseStream(saved.message);
    }
    if (previous || policy.authority.unresolvedRequests(binding.workId).length ||
        policy.ledger.pendingRequests().some((request: { task: string }) => request.task === binding.workId)) {
      throw new Error('unknown-request-needs-reconciliation');
    }
    const maxCostMicros = policy.quote(model, context, options);
    const period = policy.period();
    if (policy.ledger.snapshot(period).limitMicros > MONTHLY_SPEND_CEILING_MICROS) throw new Error('mira-monthly-limit-exceeds-usd-50');
    const nonce = randomUUID();
    // Cross-store crash gaps retain a hold and stop; neither gap grants a second send.
    const reservation = policy.ledger.reserve({ id, period, task: binding.workId, maxCostMicros });
    if (!reservation.granted) throw new Error(`request-not-admitted:${reservation.reason}`);
    try {
      policy.authority.recordIntent(id, hash, binding, nonce);
      policy.authority.assertCurrent(binding);
      supplied?.signal?.throwIfAborted();
    } catch (error) {
      // First persist proof, then release ONLY this newly granted reservation. Either cleanup
      // failure leaves a hold; replay can finish settlement from the proof, never resend.
      const proof = policy.authority.recordNotDispatched(id, hash, binding, nonce,
        { period, task: binding.workId, maxCostMicros });
      settleNotDispatched(policy.ledger, id, proof);
      throw error;
    }
    const outgoing = createAssistantMessageEventStream();
    // A synchronous transport throw leaves the reservation unknown too.
    const incoming = policy.dispatch ? policy.dispatch({ id, binding, model, context, options }) : models.streamSimple(model, context, options);
    void (async () => {
      try {
        for await (const event of incoming) {
          if (event.type !== 'done' && event.type !== 'error') outgoing.push(event);
        }
        const message = await incoming.result();
        const receipt = policy.receipt(message);
        if (message.stopReason === 'deferred' || message.stopReason === 'pending') throw new Error('unexpected-deferred-response');
        // Persist response and evidence before releasing the hold. Replay can finish interrupted settlement.
        policy.authority.recordResponse(id, JSON.stringify({ message, receipt }));
        if (receipt) policy.ledger.settle(id, receipt);
        policy.authority.assertCurrent(binding);
        finish(outgoing, message);
      } catch {
        // Never leak arbitrary provider exceptions into the model transcript or settle unknown usage as zero.
        finish(outgoing, failure(model));
      }
    })();
    return outgoing;
  }
  return new Proxy(models, {
    get(target, property) {
      if (property === 'streamSimple') return stream;
      if (property === 'completeSimple') return (model: Model<Api>, context: ModelContext, options?: SimpleStreamOptions) => stream(model, context, options).result();
      if (property === 'getModel') return target.getModel.bind(target);
      // No raw provider, auth accessor, image, classifier, deferred or alternative request escape hatch.
      throw new Error(`model-operation-not-admitted:${String(property)}`);
    },
  });
}

function settleNotDispatched(ledger: BudgetLedger, id: string,
  proof: { period: string; task: string; maxCostMicros: number; evidence: string }): void {
  const reservation = ledger.taskRequests(proof.task).find((request: { id: string }) => request.id === id);
  if (!reservation || reservation.period !== proof.period || reservation.reservedMicros !== proof.maxCostMicros)
    throw new Error('request-ledger-mismatch');
  ledger.settle(id, { actualCostMicros: 0, evidence: proof.evidence });
}

function finish(stream: AssistantMessageEventStream, message: AssistantMessage): void {
  if (message.stopReason === 'pending') throw new Error('incomplete-response');
  if (message.stopReason === 'error' || message.stopReason === 'aborted') stream.push({ type: 'error', reason: message.stopReason, error: message });
  else stream.push({ type: 'done', reason: message.stopReason, message });
  stream.end(message);
}
function responseStream(message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  finish(stream, message);
  return stream;
}
function failure(model: Model<Api>): AssistantMessage {
  return { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: 'error', errorMessage: 'model-request-unconfirmed', timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
