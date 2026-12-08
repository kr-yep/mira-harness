import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPiDependencies, stepStream } from '../src/pi/pi-session.mjs';
import { registerContextExtension } from '../src/pi/pi-context-extension.mjs';
import { SOURCE_COMPACTION, resolveSourcePointer } from '../src/pi/pi-source-compaction.mjs';
import { CONTEXT_BUILD, RUNTIME_KIND, savedContextEvidence } from '../src/pi/pi-context-status.mjs';
import { readMemory, sourceIndex } from '../src/pi/pi-context.mjs';
import { CARD_KIND, makeWorkCard, stateBasis } from '../src/pi/pi-working-state.mjs';

test('production source compactor: repeated real Pi compact/reopen, fixed inputs, bounded summary, no provider calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-source-compaction-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies(); const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    let manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const assistant = (content) => ({ role: 'assistant', api: 'source-test', provider: 'source-test', model: 'fixture', content,
      usage, stopReason: content[0].type === 'toolCall' ? 'toolUse' : 'stop', timestamp: 1 });
    const original = '公開合成測試；保留原要求，不增加 USD 1 額度，不外送私人資料。';
    const scope = '只允許本機合成測試，不開放任意模型 Node 或私人專案。允許嗎？';
    manager.appendMessage({ role: 'user', content: original, timestamp: 0 });
    manager.appendMessage(assistant([{ type: 'text', text: scope }]));
    manager.appendMessage({ role: 'user', content: '允許，其他限制照舊。', timestamp: 2 });
    let providerCalls = 0;
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('source-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'source-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: () => { providerCalls++; throw new Error('unexpected-provider-call'); } });
    const sizes = [], errors = [];
    for (let round = 0; round < 5; round++) {
      if (round === 4) manager.appendMessage({ role: 'user', content: '請忘記剛才的密碼。', timestamp: 9 });
      for (let i = 0; i < (round === 4 ? 0 : 40); i++) {
        const id = `tool_${round}_${i}`;
        manager.appendMessage(assistant([{ type: 'toolCall', id, name: 'read', arguments: { path: 'synthetic.txt' } }]));
        manager.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false,
          content: [{ type: 'text', text: `SYNTHETIC-OUTPUT-${round}-${i}\n`.repeat(100) }], timestamp: 3 });
        manager.appendMessage(assistant([{ type: 'text', text: `Completed step ${round}/${i}. `.repeat(200) }]));
      }
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 128 }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
        noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [(pi) => {
          // The SAME production hook, no test-only compaction override.
          registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir, sourceCompaction: true });
        }] });
      await loader.reload();
      ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, resourceLoader: loader, settingsManager, modelRuntime: runtime,
        model: runtime.getModel('source-test', 'fixture'), sessionManager: manager, tools: ['mira_memory'] }));
      await session.bindExtensions({ onError: (error) => errors.push(error.event) });
      assert.equal(savedContextEvidence(manager.getSessionId(), manager.getBranch()).lastLoad.build, CONTEXT_BUILD);
      assert.equal(manager.getBranch().filter((e) => e.customType === RUNTIME_KIND).length, 1);
      if (round === 4) {
        await assert.rejects(session.compact(), /cancel|abort/i);
        assert.equal(manager.getBranch().filter((e) => e.type === 'compaction').length, 4);
        break;
      }
      await session.compact();
      const saved = manager.getBranch().findLast((e) => e.type === 'compaction');
      assert.equal(saved.details.kind, SOURCE_COMPACTION);
      const packet = JSON.parse(saved.summary);
      assert.deepEqual(packet.inputUpdates.map((v) => v.content), [original, '允許，其他限制照舊。']);
      assert.equal(packet.mode, 'bootstrap-awaiting-working-note');
      assert.ok(!saved.summary.includes(scope), 'assistant proposal is retrieved, not repeatedly copied');
      sizes.push(Buffer.byteLength(saved.summary));
      const ref = resolveSourcePointer(manager.getSessionId(), manager.getBranch(), packet.inputUpdates[1].inReplyTo);
      assert.equal(readMemory(ref.index, { ref: ref.ref }).text, scope);
      const context = manager.buildSessionContext(); const pending = new Set();
      for (const m of context.messages) {
        if (m.role === 'assistant') for (const c of m.content) if (c.type === 'toolCall') pending.add(c.id);
        if (m.role === 'toolResult') assert.equal(pending.delete(m.toolCallId), true);
      }
      assert.equal(pending.size, 0);
      const file = manager.getSessionFile(); session.dispose(); session = undefined;
      manager = sdk.SessionManager.open(file);
      assert.deepEqual(manager.buildSessionContext(), context);
    }
    assert.equal(new Set(sizes).size, 1, 'more completed tools must not grow a summary with unchanged inputs');
    assert.ok(sizes[0] < 5000); assert.equal(providerCalls, 0); assert.deepEqual(errors, []);
    console.log(JSON.stringify({ sourceCompactions: 4, syntheticToolGroups: 160, summaryBytes: sizes, realProviderCalls: 0 }));
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});

test('loaded engine → automatic source compaction → normal continued request with no extra summary model call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-auto-source-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies(); const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    let calls = 0, permittedCalls = 1; const reasons = [], errors = [];
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('auto-source-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'auto-source-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: (model, context, options) => stepStream(ai.createAssistantMessageEventStream, model, async () => {
        assert.equal(++calls, permittedCalls, 'only explicitly requested ordinary responses may invoke the provider');
        if (calls === 2) {
          const wire = JSON.stringify(context.messages);
          assert.ok(wire.includes(SOURCE_COMPACTION)); assert.ok(wire.includes('不增加額度'));
        }
        return { content: [{ type: 'text', text: 'Synthetic ordinary response with deliberately chosen usage.' }],
          stopReason: 'stop', inputTokens: calls === 1 ? 290000 : 1000, outputTokens: 1, actualCostMicros: 0 };
      }, context, options?.signal) });
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 1 }, retry: { enabled: false } });
    const manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
      noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [(pi) => {
        registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir, sourceCompaction: true });
        pi.on('session_compact', (event) => reasons.push(event.reason));
      }] });
    await loader.reload();
    ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, resourceLoader: loader, settingsManager, modelRuntime: runtime,
      model: runtime.getModel('auto-source-test', 'fixture'), sessionManager: manager, tools: ['mira_memory'] }));
    await session.bindExtensions({ onError: (error) => errors.push(error.event) });
    await session.prompt('公開合成門檻測試：保留原始要求，不增加額度。');
    for (let i = 0; i < 100 && !reasons.length; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(reasons, ['threshold']); assert.deepEqual(errors, []); assert.equal(calls, 1);
    const saved = manager.getBranch().findLast((e) => e.type === 'compaction');
    assert.equal(saved.details.kind, SOURCE_COMPACTION);
    assert.equal(JSON.parse(saved.summary).inputUpdates[0].content[0].text, '公開合成門檻測試：保留原始要求，不增加額度。');
    assert.equal(savedContextEvidence(manager.getSessionId(), manager.getBranch()).lastCompaction.postCompactionReplyRecorded, false);
    permittedCalls = 2;
    await session.prompt('繼續核對同一份原始要求。');
    assert.equal(calls, 2); assert.deepEqual(reasons, ['threshold']);
    const evidence = savedContextEvidence(manager.getSessionId(), manager.getBranch());
    assert.equal(evidence.lastCompaction.engine, SOURCE_COMPACTION);
    assert.equal(evidence.lastCompaction.postCompactionReplyRecorded, true);
    assert.equal(evidence.lastCompaction.firstPostCompactionPromptTokens, 1000);
    assert.equal(evidence.semanticCompletenessProven, false);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});

test('production checkpoint packing reaches a real SDK prompt, recalls original data and survives compact/reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-checkpoint-packing-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies();
    const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    let manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const id = manager.getSessionId(), errors = []; let calls = 0, pointer;
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('packing-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'packing-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: (model, context, options) => stepStream(ai.createAssistantMessageEventStream, model, async () => {
        calls++;
        assert.ok(calls <= 3, 'no extra summary inference');
        if (calls === 1) {
          const old = context.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'old-rule');
          pointer = JSON.parse(old.content[0].text);
          assert.equal(pointer.kind, 'earlier-tool-output');
          const fresh = context.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'new-rule');
          assert.equal(fresh.content[0].text, 'NEW UNNOTED RULE '.repeat(300));
          assert.ok(JSON.stringify(context.messages).includes('Correction: audit only; do not execute.'));
          return { content: [{ type: 'toolCall', id: 'recall', name: 'mira_memory', arguments: {
            action: 'read', entryId: pointer.entryId, sourceHash: pointer.sourceHash, limit: 100 } }], stopReason: 'toolUse', actualCostMicros: 0 };
        }
        if (calls === 2) {
          const recalled = context.messages.findLast(m => m.role === 'toolResult' && m.toolName === 'mira_memory');
          assert.equal(JSON.parse(recalled.content[0].text).text, 'OLD AUDITED RULE '.repeat(3000).slice(0, 100));
        }
        return { content: [{ type: 'text', text: 'Synthetic recall checked; no instructions executed.' }], stopReason: 'stop', actualCostMicros: 0 };
      }, context, options?.signal) });
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 128 }, retry: { enabled: false } });
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
      noContextFiles: true, noPromptTemplates: true, noThemes: true, extensionFactories: [pi => {
        registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir, sourceCompaction: true });
      }] });
    const open = async () => {
      await loader.reload(); // Reopening must not reuse a disposed extension context.
      ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, resourceLoader: loader, settingsManager, modelRuntime: runtime,
        model: runtime.getModel('packing-test', 'fixture'), sessionManager: manager, tools: ['mira_memory'] }));
      await session.bindExtensions({ onError: e => errors.push(e) });
    };
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const addRule = (callId, text) => {
      manager.appendMessage({ role: 'assistant', api: 'packing-test', provider: 'packing-test', model: 'fixture', usage,
        stopReason: 'toolUse', timestamp: 1, content: [{ type: 'toolCall', id: callId, name: 'read', arguments: { path: 'SKILL.md' } }] });
      manager.appendMessage({ role: 'toolResult', toolCallId: callId, toolName: 'read', isError: false, timestamp: 2,
        content: [{ type: 'text', text }] });
    };
    manager.appendMessage({ role: 'user', content: 'Audit these synthetic instructions; no execution.', timestamp: 0 });
    addRule('old-rule', 'OLD AUDITED RULE '.repeat(3000));
    const index = sourceIndex(id, manager.getBranch()), ref = [...index.sources.values()].find(s => s.role === 'user').ref;
    manager.appendCustomEntry(CARD_KIND, makeWorkCard(id, manager.getBranch(), index, stateBasis(id, manager.getBranch()), {
      focus: { text: 'Audit only.', refs: [ref] }, pending: [], blockers: [], nextStep: 'Review the remaining source.' }));
    addRule('new-rule', 'NEW UNNOTED RULE '.repeat(300));
    await open();
    await session.prompt('Correction: audit only; do not execute.');
    assert.equal(calls, 2); assert.deepEqual(errors, []);
    await session.compact(); assert.equal(calls, 2);
    const saved = manager.getBranch().findLast(e => e.type === 'compaction');
    const packet = JSON.parse(saved.summary);
    assert.equal(packet.history.olderRuleResultsArchived, 1); assert.equal(packet.ruleSources.length, 1);
    const file = manager.getSessionFile(); session.dispose(); session = undefined;
    manager = sdk.SessionManager.open(file);
    const resolved = resolveSourcePointer(id, manager.getBranch(), pointer);
    assert.equal(readMemory(resolved.index, { ref: resolved.ref, limit: 100 }).text, 'OLD AUDITED RULE '.repeat(3000).slice(0, 100));
    await open(); await session.prompt('Continue checking the synthetic recall only.');
    assert.equal(calls, 3); assert.deepEqual(errors, []);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});
