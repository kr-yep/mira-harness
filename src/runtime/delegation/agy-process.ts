import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { isAbsolute } from 'node:path';
import {randomUUID} from 'node:crypto';
import {OwnedAgyProcess,type LocalExecution,type LocalProcessOptions} from './agy-local-process.ts';

export type AgyInput = { executable: string; cwd: string; model: string; prompt: string;
  conversationId?: string; deadlineProfile?:'agy-long-v1'; timeoutMs: number; signal?: AbortSignal };
export type AgyResult = { state: 'completed' | 'unconfirmed' | 'not-started'; reason?: string;
  localExecution?:LocalExecution;
  reportedModel?: string;
  conversationId?: string; response?: string; usage?: Record<string, number>; numTurns?: number;
  /** Set by the checked loop: repairs spent, why it stopped, and the last review verdict. */
  loop?: {repairs:number;stoppedBy:string;review?:string};
  wallMs: number; stdout: string; stderr: string; exitCode: number | null };
export type SpawnAgy = (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
const unresolvedProcesses=new Map<string,OwnedAgyProcess>();
const stoppedProcesses=new Map<string,LocalExecution>();
export function ownsAgyTurnTermination(executorId:string):boolean{return unresolvedProcesses.has(executorId)||stoppedProcesses.has(executorId);}
export function hasUnresolvedAgyTurnTermination(executorId:string):boolean{return unresolvedProcesses.has(executorId);}
/** Host-only same-process retry of an original retained handle, never a PID-only kill or model resend. */
export async function retryAgyTurnTermination(executorId:string):Promise<LocalExecution>{
  const stopped=stoppedProcesses.get(executorId);if(stopped)return {...stopped};
  const local=unresolvedProcesses.get(executorId);if(!local)throw Error('agy-local-executor-not-owned');
  const result={...await local.stop(),executorId};if(result.state==='stopped'){unresolvedProcesses.delete(executorId);stoppedProcesses.set(executorId,result);}return result;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const agyDiagnosticFailure = /timed?\s*out|timeout|permission.*denied|auto-denied|hook.*fail|MODULE_NOT_FOUND/i;
/** RESOURCE_EXHAUSTED alone is ambiguous; only explicit diagnostics classify the pool. */
export function classifyAgyFailure(text: string): 'quota-exhausted' | 'rate-limited' | undefined {
  if (/quota.*(exhaust|exceed)|(?:daily|monthly|subscription).*(?:limit.*reach|exhaust)/i.test(text)) return 'quota-exhausted';
  if (/rate[\s._-]*limit|too many requests|\b429\b/i.test(text)) return 'rate-limited';
  return undefined;
}
export function isAgyModelSelectionFailure(text: string): boolean {
  return /\binvalid model selection\b|\bis not recognized as a known model\b/i.test(text) &&
    !/\bRESOURCE_EXHAUSTED\b/i.test(text);
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isZeroTurnAgyFailure(result: Record<string, unknown>): boolean {
  return typeof result.status === 'string' && result.status !== 'SUCCESS' && result.num_turns === 0 &&
    object(result.usage) && result.usage.total_tokens === 0 && Object.values(result.usage).every(tokens => tokens === 0);
}
/** One bounded turn through documented stdin NDJSON; no retries, model fallback or permission bypass. */
export async function runAgyTurn(input: AgyInput, spawnAgy: SpawnAgy = spawn,localOptions:LocalProcessOptions={}): Promise<AgyResult> {
  const started = Date.now();
  const empty = (reason: string): AgyResult => ({ state: 'not-started', reason, wallMs: Date.now() - started,
    stdout: '', stderr: '', exitCode: null });
  if (input.signal?.aborted) return empty('aborted');
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || Buffer.byteLength(input.prompt) > 256 * 1024 ||
    !isAbsolute(input.cwd) || !isAbsolute(input.executable) || !/^[a-z0-9][a-z0-9.-]{0,100}$/.test(input.model) ||
    !Number.isInteger(input.timeoutMs) || input.timeoutMs < 100 || input.timeoutMs > (input.deadlineProfile==='agy-long-v1'?1800000:180000) ||
    (input.deadlineProfile!==undefined&&input.deadlineProfile!=='agy-long-v1') ||
    (input.conversationId !== undefined && !uuid.test(input.conversationId))) return empty('invalid-input');
  return new Promise(resolve => {
    let stdout = '', stderr = '', bytes = 0, settled = false, stopped: string | undefined;
    let spawned = false;
    let child: ChildProcessWithoutNullStreams;
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'plan',
      '--disable-slash-commands', '--model', input.model, '--print-timeout', Math.ceil(input.timeoutMs / 1000) + 's'];
    if (input.conversationId) args.push('--conversation', input.conversationId);
    try { child = spawnAgy(input.executable, args, { cwd: input.cwd, shell: false, windowsHide: true }); }
    catch { resolve(empty('spawn-failed')); return; }
    const local=new OwnedAgyProcess(child,localOptions);
    const executorId=randomUUID();
    const finish = (state: AgyResult['state'], reason?: string, extra: Partial<AgyResult> = {}) => {
      if (settled) return;
      settled = true; clearTimeout(deadline); input.signal?.removeEventListener('abort', abort);
      resolve({ state, reason, stdout, stderr, wallMs: Date.now() - started, exitCode: child.exitCode,localExecution:local.status(), ...extra });
    };
    const stop = (reason: string) => {
      if (settled || stopped) return;
      stopped = reason;
      void local.stop().then(observation=>{
        const localExecution={...observation,executorId};
        if(localExecution.state==='termination-unknown')unresolvedProcesses.set(executorId,local);
        finish('unconfirmed',reason,{localExecution});
      });
    };
    const abort = () => stop('aborted');
    const deadline = setTimeout(() => stop('timeout'), input.timeoutMs + 3000);
    child.once('spawn', () => { spawned = true; });
    child.once('error', () => {
      if (!spawned) finish('not-started', 'spawn-failed',{localExecution:{state:'stopped',pid:null,
        observedAt:Date.now(),evidence:'not-spawned',exitCode:null,signal:null}});
      else stop('process-error');
    });
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) abort();
    const collect = (name: 'stdout' | 'stderr', text: string) => {
      if (stopped || settled) return;
      bytes += Buffer.byteLength(text);
      if (bytes > 2 * 1024 * 1024) { stop('output-limit'); return; }
      if (name === 'stdout') stdout += text; else stderr += text;
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', text => collect('stdout', text));
    child.stderr.on('data', text => collect('stderr', text));
    child.stdin.on('error', () => stop('stdin-failed'));
    child.once('close', code => {
      if (settled) return;
      if (stopped) return; // stop owns resolution after close/termination evidence is captured.
      let events: unknown[];
      try { events = stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
      catch { finish('unconfirmed', 'invalid-ndjson'); return; }
      const results = events.filter(event => object(event) && event.event === 'result');
      const event = results[0];
      const result = object(event) && object(event.result) ? event.result : undefined;
      const errorText = stderr + (result?.status !== 'SUCCESS' ? ` ${result?.status ?? ''} ${result?.error ?? ''}` : '');
      if (agyDiagnosticFailure.test(errorText)) { finish('unconfirmed', 'cli-diagnostic-failure'); return; }
      const poolFailure = classifyAgyFailure(errorText);
      if (poolFailure) { finish('unconfirmed', poolFailure); return; }
      if (code !== null && code !== 0 && results.length === 1 && result && isZeroTurnAgyFailure(result) &&
        isAgyModelSelectionFailure(errorText) && events.every(event => object(event) && (event.event === 'init' || event.event === 'result'))) {
        finish('not-started', 'invalid-model-selection', { exitCode: code }); return;
      }
      if (code !== 0 || results.length !== 1 || !result || result.status !== 'SUCCESS' ||
        typeof result.response !== 'string' || !result.response.trim()) {
        finish('unconfirmed', 'incomplete-result'); return;
      }
      const conversation = result.conversation_id;
      const init = events.find(event => object(event) && event.event === 'init');
      const reportedModel = object(init) && object(init.init) ? init.init.model : undefined;
      if (reportedModel !== undefined && reportedModel !== input.model) {
        finish('unconfirmed', 'model-mismatch'); return;
      }
      if (typeof conversation !== 'string' || !uuid.test(conversation) ||
        (input.conversationId && conversation !== input.conversationId) ||
        events.some(event => object(event) && event.event === 'init' &&
          event.conversation_id !== undefined && event.conversation_id !== conversation)) {
        finish('unconfirmed', 'conversation-mismatch'); return;
      }
      const usage = result.usage, turns = result.num_turns;
      if (!object(usage) || ['input_tokens', 'output_tokens', 'total_tokens'].some(key => !Object.hasOwn(usage, key)) ||
        Object.values(usage).some(v => typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) ||
        typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns < 1) {
        finish('unconfirmed', 'invalid-usage'); return;
      }
      finish('completed', undefined, { conversationId: conversation, response: result.response,
        usage: usage as Record<string, number>, numTurns: turns, exitCode: code,
        ...(typeof reportedModel === 'string' ? { reportedModel } : {}) });
    });
    if (!stopped) child.stdin.end(JSON.stringify({ event: 'user', message: { content: input.prompt } }) + '\n');
  });
}
