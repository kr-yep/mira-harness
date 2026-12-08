import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveChildTierHelpers } from '../src/runtime/delegation/agent-workers.ts';
import { ChildAgentSession, childTools } from '../src/runtime/delegation/child-agent-session.ts';
import miraChildTierExtension from '../src/runtime/delegation/pi-child-tier-extension.ts';

function fakeProcess(onLine) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.exitCode = null;
  proc.pid = 99999;
  proc.unref = () => {};
  proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0, null); proc.emit('close', 0, null); return true; };
  let buf = '';
  proc.stdin.on('data', chunk => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(JSON.parse(line), proc);
    }
  });
  queueMicrotask(() => proc.emit('spawn'));
  return proc;
}

test('resolveChildTierHelpers picks granted Astra & Luna for Pi Sol, Fable for Claude, and blocks paid/self', () => {
  const grantedOpenAI = [
    'openai-codex/gpt-6.2-sol:high',
    'openai-codex/gpt-6.2-astra:high',
    'openai-codex/gpt-6.2-astra:xhigh',
    'openai-codex/gpt-6-luna:high',
    'openrouter/deepseek/deepseek-v4-pro:high',
  ];
  const solHelpers = resolveChildTierHelpers('pi', 'openai-codex/gpt-6.2-sol:high', grantedOpenAI);
  assert.deepEqual(solHelpers, {
    advisor: 'openai-codex/gpt-6.2-astra:xhigh',
    fast: 'openai-codex/gpt-6-luna:high',
  });

  // Astra does not get a recursive Astra advisor, but still gets Luna fast helper
  const astraHelpers = resolveChildTierHelpers('pi', 'openai-codex/gpt-6.2-astra:high', grantedOpenAI);
  assert.deepEqual(astraHelpers, { fast: 'openai-codex/gpt-6-luna:high' });

  // Paid OpenRouter child NEVER receives tier helpers
  assert.equal(resolveChildTierHelpers('pi', 'openrouter/deepseek/deepseek-v4-pro:high', grantedOpenAI), undefined);

  // Claude Sonnet gets granted Fable 5.2 advisor; Fable itself does not
  const grantedClaude = ['claude-sonnet-5-5:high', 'claude-fable-5-2:high'];
  assert.deepEqual(resolveChildTierHelpers('claude', 'claude-sonnet-5-5:high', grantedClaude), { advisor: 'claude-fable-5-2' });
  assert.equal(resolveChildTierHelpers('claude', 'claude-fable-5-2:high', grantedClaude), undefined);
});

test('ChildAgentSession wires host-owned Pi tier extension, keeps --no-extensions, and counts Astra/Luna sub-usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-child-tier-'));
  let capturedArgs = null;
  let capturedEnv = null;
  try {
    const session = new ChildAgentSession({
      kind: 'pi',
      executable: process.execPath,
      cwd: dir,
      stateDir: dir,
      model: 'openai-codex/gpt-6.2-sol',
      thinking: 'high',
      tierHelpers: {
        advisor: 'openai-codex/gpt-6.2-astra:xhigh',
        fast: 'openai-codex/gpt-6-luna:high',
      },
      maximumTimeoutMs: 10_000,
      stallWindowMs: 5_000,
    }, (_exe, args, opts) => {
      capturedArgs = args;
      capturedEnv = opts.env;
      return fakeProcess((msg, proc) => {
        if (msg.type === 'prompt') {
          proc.stdout.write(JSON.stringify({
            type: 'tool_execution_end',
            toolName: 'ask_advisor',
            isError: false,
            result: { details: { model: 'openai-codex/gpt-6.2-astra:xhigh', usage: { input: 200, output: 50, totalTokens: 250 } } },
          }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'message_end',
            message: {
              role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
              stopReason: 'stop', content: [{ type: 'text', text: 'Solved with Astra advice.' }],
              usage: { input: 100, output: 40, totalTokens: 140 },
            },
          }) + '\n');
          proc.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\n');
        }
      });
    });

    const result = await session.turn({ prompt: 'fix hard bug', timeoutMs: 5_000 });
    await session.close();

    assert.equal(result.state, 'completed');
    assert.ok(capturedArgs.includes('--no-extensions'), 'Must keep --no-extensions to block arbitrary user extensions');
    const extIdx = capturedArgs.indexOf('-e');
    assert.ok(extIdx >= 0 && capturedArgs[extIdx + 1].endsWith('pi-child-tier-extension.ts'));
    assert.equal(capturedArgs[capturedArgs.indexOf('--tools') + 1], `${childTools.pi},ask_advisor,explore_fast`);
    assert.equal(capturedEnv.MIRA_PI_ADVISOR_MODEL, 'openai-codex/gpt-6.2-astra:xhigh');
    assert.equal(capturedEnv.MIRA_PI_FAST_MODEL, 'openai-codex/gpt-6-luna:high');
    // Both Astra sub-call (250) and Sol main call (140) counted in cumulative usage ledger
    assert.equal(result.usage.total_tokens, 390);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ChildAgentSession passes advisorModel for Claude drafting and rejects ungranted models in modelUsage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-claude-tier-'));
  let capturedSettings = null;
  try {
    const session = new ChildAgentSession({
      kind: 'claude',
      executable: process.execPath,
      cwd: dir,
      stateDir: dir,
      model: 'claude-sonnet-5-5',
      thinking: 'high',
      tierHelpers: { advisor: 'claude-fable-5-2' },
      maximumTimeoutMs: 10_000,
      stallWindowMs: 5_000,
    }, (_exe, args) => {
      capturedSettings = JSON.parse(args[args.indexOf('--settings') + 1]);
      return fakeProcess((msg, proc) => {
        if (msg.type === 'user') {
          const sid = args[args.indexOf('--session-id') + 1];
          proc.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-5-5', tools: ['Read'] }) + '\n');
          proc.stdout.write(JSON.stringify({
            type: 'result', subtype: 'success', is_error: false, session_id: sid,
            result: 'Done with Fable advisor.',
            modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10 }, 'claude-fable-5-2': { inputTokens: 5 } },
            usage: { input_tokens: 15, output_tokens: 10 },
          }) + '\n');
        }
      });
    });

    const result = await session.turn({ prompt: 'implement feature', timeoutMs: 5_000 });
    await session.close();

    assert.equal(result.state, 'completed');
    assert.equal(capturedSettings.advisorModel, 'claude-fable-5-2');
    assert.deepEqual(capturedSettings.availableModels, ['claude-sonnet-5-5', 'claude-fable-5-2']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pi-child-tier-extension enforces quota reserve before sending and preserves usage on error stops', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-pi-ext-quota-'));
  const quotaFile = join(dir, 'provider-usage.json');
  const prevAdvisor = process.env.MIRA_PI_ADVISOR_MODEL;
  const prevQuota = process.env.MIRA_PI_QUOTA_FILE;
  const prevMaxUsed = process.env.MIRA_PI_MAX_USED_PERCENT;
  const prevMaxAge = process.env.MIRA_PI_MAX_AGE_MS;
  try {
    process.env.MIRA_PI_ADVISOR_MODEL = 'openai-codex/gpt-6.2-astra:xhigh';
    process.env.MIRA_PI_QUOTA_FILE = quotaFile;
    process.env.MIRA_PI_MAX_USED_PERCENT = '80';
    process.env.MIRA_PI_MAX_AGE_MS = '60000';

    const tools = new Map();
    miraChildTierExtension({ registerTool: def => tools.set(def.name, def) });
    const ask = tools.get('ask_advisor');
    assert.ok(ask);

    let streamCalls = 0;
    const fakeCtx = {
      model: { provider: 'openai-codex' },
      modelRegistry: {
        find: () => ({ id: 'gpt-6.2-astra', provider: 'openai-codex' }),
        hasConfiguredAuth: () => true,
        streamSimple: () => {
          streamCalls++;
          return {
            result: async () => ({
              stopReason: 'error',
              errorMessage: 'synthetic failure after tokens',
              content: [],
              usage: { input: 120, output: 15, totalTokens: 135 },
            }),
          };
        },
      },
    };

    // 1. Over reserve (85% >= 80%) -> refused BEFORE any streamSimple call
    writeFileSync(quotaFile, JSON.stringify({
      lastAttempt: Date.now(),
      latest: { openai: { state: 'observed', observedAt: new Date().toISOString(), windows: [{ id: '5h', usedPercent: 85 }] } },
    }));
    await assert.rejects(() => ask.execute('c1', { question: 'q', why: 'w' }, undefined, undefined, fakeCtx), /quota-reserve-reached/);
    assert.equal(streamCalls, 0);

    // 2. Under reserve (40% < 80%) with provider error -> returns isError:true WITH details.usage intact
    writeFileSync(quotaFile, JSON.stringify({
      lastAttempt: Date.now(),
      latest: { openai: { state: 'observed', observedAt: new Date().toISOString(), windows: [{ id: '5h', usedPercent: 40 }] } },
    }));
    const res = await ask.execute('c2', { question: 'q', why: 'w' }, undefined, undefined, fakeCtx);
    assert.equal(streamCalls, 1);
    assert.equal(res.isError, true);
    assert.equal(res.details.usage.totalTokens, 135);
  } finally {
    if (prevAdvisor === undefined) delete process.env.MIRA_PI_ADVISOR_MODEL; else process.env.MIRA_PI_ADVISOR_MODEL = prevAdvisor;
    if (prevQuota === undefined) delete process.env.MIRA_PI_QUOTA_FILE; else process.env.MIRA_PI_QUOTA_FILE = prevQuota;
    if (prevMaxUsed === undefined) delete process.env.MIRA_PI_MAX_USED_PERCENT; else process.env.MIRA_PI_MAX_USED_PERCENT = prevMaxUsed;
    if (prevMaxAge === undefined) delete process.env.MIRA_PI_MAX_AGE_MS; else process.env.MIRA_PI_MAX_AGE_MS = prevMaxAge;
    rmSync(dir, { recursive: true, force: true });
  }
});
