import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPiDependencies, stepStream } from '../src/pi/pi-session.mjs';
import { registerContextExtension } from '../src/pi/pi-context-extension.mjs';
import { CARD_KIND, stateBasis, makeWorkCard, prepareStateCompaction } from '../src/pi/pi-working-state.mjs';
import { sourceIndex, readMemory, MODE_KIND, NOTE_KIND } from '../src/pi/pi-context.mjs';

test('real Pi SDK: projected provider context, exact recall, checkpoint, restart, branch denial and reversible off/audit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-pi-context-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies(); const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    const moduleLoader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, noExtensions: true, noSkills: true,
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [fileURLToPath(new URL('../extensions/mira-context.ts', import.meta.url))] });
    await moduleLoader.reload(); assert.deepEqual(moduleLoader.getExtensions().errors, [], 'actual TypeScript extension must load through Pi');
    const provider = 'mira-context-offline'; const modelDefinition = { id: 'fixture', name: 'Offline fixture', reasoning: false,
      input: ['text'], contextWindow: 200000, maxTokens: 2048, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const sm = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const userId = sm.appendMessage({ role: 'user', content: '原要求：不可外送私人資料，保留更正；合成資料測試。', timestamp: 1 });
    const rawOutput = 'PUBLIC-EXACT-CANARY: negative correction must survive\n'.repeat(300);
    for (let i = 0; i < 7; i++) {
      sm.appendMessage({ role: 'assistant', api: 'mira-context-fake-api', provider, model: 'fixture', usage, stopReason: 'toolUse', timestamp: i + 2,
        content: [{ type: 'toolCall', id: `seed${i}`, name: 'fixture', arguments: {} }] });
      sm.appendMessage({ role: 'toolResult', toolCallId: `seed${i}`, toolName: 'fixture', content: [{ type: 'text', text: rawOutput }], isError: false, timestamp: i + 20 });
    }
    const file = sm.getSessionFile(); let savedRef, calls = 0, mode = 'on'; const errors = [];
    async function open(manager) {
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
        noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: 'REQUIRED-SYSTEM-POLICY: preserve authorization and requirements.',
        extensionFactories: [(pi) => registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir })] });
      await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
      runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null, modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
      runtime.registerProvider(provider, { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'mira-context-fake-api', models: [modelDefinition],
        streamSimple: (model, context, options) => stepStream(ai.createAssistantMessageEventStream, model, async () => {
          calls++; assert.ok(context.systemPrompt.includes('REQUIRED-SYSTEM-POLICY'));
          const text = JSON.stringify(context.messages); assert.ok(text.includes('不可外送私人資料'));
          const results = context.messages.filter((m) => m.role === 'toolResult');
          if (mode !== 'on') { assert.ok(!text.includes('earlier-tool-output')); return answer([{ type: 'text', text: 'Original context retained.' }]); }
          const stub = results.map((m) => { try { return JSON.parse(m.content[0].text); } catch { return null; } }).find((x) => x?.kind === 'earlier-tool-output');
          assert.ok(stub); savedRef ??= stub.ref;
          if (calls === 1) return answer([{ type: 'toolCall', id: 'recall', name: 'mira_memory', arguments: { action: 'read', ref: savedRef, limit: 1000 } }]);
          if (calls === 2) {
            const recalled = JSON.parse(results.at(-1).content[0].text); assert.equal(recalled.text, rawOutput.slice(0, 1000));
            return answer([{ type: 'toolCall', id: 'note', name: 'mira_memory', arguments: { action: 'checkpoint', nextStep: 'Run remaining scoped regression; do not claim success early.', refs: [savedRef] } }]);
          }
          if (calls === 3) assert.ok(text.includes('assistant-working-note-not-owner-requirements-or-proof'));
          return answer([{ type: 'text', text: 'Synthetic checks complete.' }]);
        }, context, options?.signal),
      });
      const result = await sdk.createAgentSession({ cwd: dir, agentDir, resourceLoader: loader, settingsManager,
        modelRuntime: runtime, model: runtime.getModel(provider, 'fixture'), sessionManager: manager,
        tools: calls === 0 ? ['mira_memory'] : undefined, customTools: [] });
      session = result.session; await session.bindExtensions({ onError: (error) => errors.push(error.event) });
      assert.ok(session.getActiveToolNames().includes('mira_memory'), 'dynamic recall tool must work with explicit allowlist and default policy');
    }
    function answer(content) { return { content, stopReason: content[0].type === 'toolCall' ? 'toolUse' : 'stop', inputTokens: 0, outputTokens: 0, actualCostMicros: 0 }; }
    await open(sm); await session.prompt('繼續這個公開合成測試。');
    assert.equal(calls, 3); assert.deepEqual(errors, []);
    assert.ok(sm.getBranch().some((e) => e.type === 'custom' && e.customType === NOTE_KIND));
    assert.equal(sm.getBranch().filter((e) => e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === 'fixture')[0].message.content[0].text, rawOutput);
    session.dispose(); session = undefined; runtime.dispose?.();
    const reopened = sdk.SessionManager.open(file); await open(reopened);
    assert.equal(readMemory(sourceIndex(reopened.getSessionId(), reopened.getBranch()), { ref: savedRef, limit: 1000 }).text, rawOutput.slice(0, 1000));
    mode = 'audit'; await session.prompt('/mira-context audit'); await session.prompt('更正：現在僅盤點。');
    mode = 'off'; await session.prompt('/mira-context off'); await session.prompt('維持原上下文。');
    assert.ok(reopened.getBranch().some((e) => e.type === 'custom' && e.customType === MODE_KIND && e.data.mode === 'off'));
    assert.deepEqual(errors, []);
    const persisted = await readFile(file, 'utf8'); assert.ok(persisted.includes('PUBLIC-EXACT-CANARY')); assert.ok(!persisted.includes('"kind":"earlier-tool-output"'));
    reopened.branch(userId);
    assert.throws(() => readMemory(sourceIndex(reopened.getSessionId(), reopened.getBranch()), { ref: savedRef }), /reference-unavailable/);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});

test('test-only compaction hook: real Pi persists source-preserving candidate and complete tail with zero provider calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-state-compact-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies();
    const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    const sm = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const original = '公開合成測試。不要增加額度，不授權私人資料外送。';
    const correction = '更正：保留錯誤案例和未核銷款项，不要把 unknown 當成零。';
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const assistant = (content) => ({ role: 'assistant', api: 'state-fake', provider: 'state-offline', model: 'fixture', usage,
      content, stopReason: content[0].type === 'toolCall' ? 'toolUse' : 'stop', timestamp: 2 });
    sm.appendMessage({ role: 'user', content: original, timestamp: 1 });
    for (let i = 0; i < 4; i++) {
      sm.appendMessage(assistant([{ type: 'toolCall', id: `read${i}`, name: 'read', arguments: { path: 'synthetic.txt' } }]));
      sm.appendMessage({ role: 'toolResult', toolCallId: `read${i}`, toolName: 'read', isError: false,
        content: [{ type: 'text', text: 'SYNTHETIC-ORIGINAL\n'.repeat(600) }], timestamp: 3 + i });
    }
    sm.appendMessage({ role: 'user', content: correction, timestamp: 10 });
    sm.appendMessage(assistant([{ type: 'text', text: 'Next: retain the original source before compaction.' }]));
    const branch = sm.getBranch(), ix = sourceIndex(sm.getSessionId(), branch);
    const user = [...ix.sources.values()].find((s) => s.role === 'user').ref;
    const source = [...ix.sources.values()].find((s) => s.role === 'toolResult').ref;
    const card = makeWorkCard(sm.getSessionId(), branch, ix, stateBasis(sm.getSessionId(), branch), {
      focus: { text: 'Source-preserving compaction fixture', refs: [user] }, pending: [{ text: 'Check persisted source and tail', refs: [source] }],
      blockers: [], nextStep: 'Compare the restored session without provider inference.' });
    sm.appendCustomEntry(CARD_KIND, card);
    let providerCalls = 0, hookCalls = 0; const errors = [];
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('state-offline', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'state-fake',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 200000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }], streamSimple: () => { providerCalls++; throw new Error('unexpected-provider-call'); } });
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 32 }, retry: { enabled: false } });
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
      noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [(pi) => {
        registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir });
        // This overriding hook exists ONLY in this synthetic test. Production
        // does not treat a structurally ready card as semantic approval.
        pi.on('session_before_compact', (event, ctx) => {
          hookCalls++; const p = prepareStateCompaction(ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch());
          assert.equal(p.ready, true);
          return { compaction: { summary: p.summary, details: p.details, firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore } };
        });
      }] });
    await loader.reload();
    ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, resourceLoader: loader, settingsManager, modelRuntime: runtime,
      model: runtime.getModel('state-offline', 'fixture'), sessionManager: sm, tools: ['mira_memory'] }));
    await session.bindExtensions({ onError: (error) => errors.push(error.event) });
    await session.compact();
    assert.equal(hookCalls, 1); assert.equal(providerCalls, 0); assert.deepEqual(errors, []);
    const compacted = sm.getBranch().findLast((e) => e.type === 'compaction');
    const packet = JSON.parse(compacted.summary);
    assert.deepEqual(packet.originalInputs.map((e) => e.content), [original, correction]);
    assert.ok(readMemory(sourceIndex(sm.getSessionId(), sm.getBranch()), { ref: source }).text.startsWith('SYNTHETIC-ORIGINAL'));
    const context = sm.buildSessionContext(); const pending = new Set();
    for (const message of context.messages) {
      if (message.role === 'assistant') for (const c of message.content) if (c.type === 'toolCall') pending.add(c.id);
      if (message.role === 'toolResult') assert.equal(pending.delete(message.toolCallId), true);
    }
    assert.equal(pending.size, 0);
    const file = sm.getSessionFile(); session.dispose(); session = undefined;
    assert.deepEqual(sdk.SessionManager.open(file).buildSessionContext(), context);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});
