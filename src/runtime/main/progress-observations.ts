import { createHash } from 'node:crypto';

export type ProgressEvent = {
  tool: string;
  argumentsHash: string;
  sourceHash: string;
  resultHash: string;
  resultState: 'success' | 'error' | 'unknown';
  progressHash: string;
};

export type ProgressState = {
  seen: Record<string, number>;
  progressHash: string | null;
};

export type ProgressWarning = {
  kind: 'unchanged-observation' | 'repeated-error';
  repeats: number;
  fingerprint: string;
};

const HASH_RE = /^[0-9a-f]{64}$/;
const TOOL_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const EVENT_KEYS = new Set(['tool', 'argumentsHash', 'sourceHash', 'resultHash', 'resultState', 'progressHash']);
const STATE_KEYS = new Set(['seen', 'progressHash']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function validateEvent(e: unknown): asserts e is ProgressEvent {
  if (!isPlainObject(e)) throw new TypeError('Event must be a plain object');
  const keys = Object.keys(e);
  if (keys.length !== EVENT_KEYS.size || keys.some((k) => !EVENT_KEYS.has(k))) {
    throw new TypeError('Event has invalid or unexpected keys');
  }
  const { tool, argumentsHash, sourceHash, resultHash, resultState, progressHash } = e as Record<string, unknown>;
  if (typeof tool !== 'string' || !TOOL_RE.test(tool)) throw new TypeError('Invalid tool identifier');
  if (typeof argumentsHash !== 'string' || !HASH_RE.test(argumentsHash)) throw new TypeError('Invalid argumentsHash');
  if (typeof sourceHash !== 'string' || !HASH_RE.test(sourceHash)) throw new TypeError('Invalid sourceHash');
  if (typeof resultHash !== 'string' || !HASH_RE.test(resultHash)) throw new TypeError('Invalid resultHash');
  if (typeof progressHash !== 'string' || !HASH_RE.test(progressHash)) throw new TypeError('Invalid progressHash');
  if (resultState !== 'success' && resultState !== 'error' && resultState !== 'unknown') {
    throw new TypeError('Invalid resultState');
  }
}

function validateState(s: unknown): asserts s is ProgressState {
  if (!isPlainObject(s)) throw new TypeError('State must be a plain object');
  const keys = Object.keys(s);
  if (keys.length !== STATE_KEYS.size || keys.some((k) => !STATE_KEYS.has(k))) {
    throw new TypeError('State has invalid or unexpected keys');
  }
  const { seen, progressHash } = s as Record<string, unknown>;
  if (progressHash !== null && (typeof progressHash !== 'string' || !HASH_RE.test(progressHash))) {
    throw new TypeError('Invalid state progressHash');
  }
  if (!isPlainObject(seen)) throw new TypeError('State seen must be a plain object');
  for (const [k, v] of Object.entries(seen)) {
    if (k === '__proto__' || !HASH_RE.test(k)) throw new TypeError('Invalid key in seen record');
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new TypeError('Invalid seen count');
  }
}

export function observeProgress(
  state: ProgressState,
  event: ProgressEvent,
  warningAfter: number
): { state: ProgressState; warning: ProgressWarning | null } {
  validateState(state);
  validateEvent(event);
  if (!Number.isSafeInteger(warningAfter) || warningAfter < 2 || warningAfter > 1000) {
    throw new RangeError('warningAfter must be a safe integer between 2 and 1000');
  }

  if (event.resultState === 'unknown') {
    return {
      state: {seen: {...state.seen},progressHash: state.progressHash},
      warning: null
    };
  }

  const canonicalPayload = `tool:${event.tool}|args:${event.argumentsHash}|src:${event.sourceHash}|res:${event.resultHash}|state:${event.resultState}`;
  const fingerprint = createHash('sha256').update(canonicalPayload).digest('hex');

  const isProgressChanged = state.progressHash !== event.progressHash;
  const prevCount = !isProgressChanged && Object.hasOwn(state.seen,fingerprint) ? (state.seen[fingerprint] ?? 0) : 0;
  if (prevCount >= Number.MAX_SAFE_INTEGER) {
    throw new OverflowError('Counter overflow for fingerprint');
  }
  const count = prevCount + 1;
  const nextSeen: Record<string, number> = isProgressChanged?{[fingerprint]:count}:{...state.seen,[fingerprint]:count};

  let warning: ProgressWarning | null = null;
  if (count === warningAfter) {
    warning = {
      kind: event.resultState === 'error' ? 'repeated-error' : 'unchanged-observation',
      repeats: count,
      fingerprint
    };
  }

  return {
    state: {
      seen: nextSeen,
      progressHash: event.progressHash
    },
    warning
  };
}

class OverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OverflowError';
  }
}
