import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPiDependencies, stepStream } from '../src/pi/pi-session.mjs';
import { registerContextExtension } from '../src/pi/pi-context-extension.mjs';
import { SOURCE_COMPACTION } from '../src/pi/pi-source-compaction.mjs';
import { sourceIndex } from '../src/pi/pi-context.mjs';
import { CARD_KIND, makeWorkCard, stateBasis } from '../src/pi/pi-working-state.mjs';

// Deterministic SDK/wire test, not evidence that a real model always recalls scope.
test('normal continuation retrieves the entire assent antecedent after compact/reopen, with later revocation still visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-assent-wire-')); let runtime, session;
  try {
    const { sdk, ai, Type } = await loadPiDependencies(), agentDir = join(dir, 'agent'); await mkdir(agentDir);
    let manager = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const proposal = '這是合成提案😀。\n'.repeat(1000) + '尾部關鍵條件：只做草稿，不提權、不增加 USD 1 額度；寄送須另外確認。';
    const correction = '撤銷任何寄送提議，其他限制照舊；費用未知，不要填零。';
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const say = (text) => manager.appendMessage({ role: 'assistant', api: 'assent-test', provider: 'assent-test', model: 'fixture',
      content: [{ type: 'text', text }], stopReason: 'stop', usage, timestamp: 1 });
    manager.appendMessage({ role: 'user', content: '整理公開活動草稿，不連外、不新增付費。', timestamp: 0 });
    say(proposal); manager.appendMessage({ role: 'user', content: '同意，其他限制照舊。', timestamp: 2 });
    manager.appendMessage({ role: 'user', content: correction, timestamp: 3 });
    const ix = sourceIndex(manager.getSessionId(), manager.getBranch());
    const firstUser = [...ix.sources.values()].filter(s => s.role === 'user').at(-1).ref;
    manager.appendCustomEntry(CARD_KIND, makeWorkCard(manager.getSessionId(), manager.getBranch(), ix,
      stateBasis(manager.getSessionId(), manager.getBranch()), {
        focus: { text: '整理草稿。', refs: [firstUser] }, pending: [{ text: '核對原始範圍，不從筆記推定權限。', refs: [firstUser] }],
        blockers: [], nextStep: '查原始約定與後續更正再做。',
      }));
    say('準備接續同一份草稿。');
    let calls = 0, pointer, complete = false;
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('assent-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'assent-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: (model, context, options) => stepStream(ai.createAssistantMessageEventStream, model, async () => {
        assert.ok(++calls <= 10);
        const texts = context.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'text').map(b => b.text) : [m.content]);
        const summary = texts.find(t => typeof t === 'string' && t.includes('<summary>') && t.includes(SOURCE_COMPACTION));
        assert.ok(summary);
        const packet = JSON.parse(summary.slice(summary.indexOf('<summary>') + 9, summary.lastIndexOf('</summary>')).trim());
        assert.equal(packet.mode, 'working-note-and-history'); assert.deepEqual(packet.inputUpdates, []);
        assert.ok(!summary.includes('尾部關鍵條件')); assert.ok(!summary.includes(correction));
        const results = context.messages.filter(m => m.role === 'toolResult' && m.toolName === 'mira_memory')
          .map(m => JSON.parse(m.content[0].text));
        const history = results.find(r => r.kind === 'native-history-page');
        if (!history) return { content: [{ type: 'toolCall', id: `history${calls}`, name: 'mira_memory', arguments: packet.history.browse }],
          stopReason: 'toolUse', inputTokens: 1000, outputTokens: 10, actualCostMicros: 0 };
        assert.equal(history.hasMore, false);
        assert.ok(history.entries.some(x => x.content === correction), 'a note omission is recoverable, not erased');
        pointer ??= history.entries.find(x => x.content === '同意，其他限制照舊。').inReplyTo;
        const parts = results.filter(r => r.representation);
        const last = parts.at(-1);
        if (!last || last.nextOffset !== null) return { content: [{ type: 'toolCall', id: `recall${calls}`, name: 'mira_memory',
          arguments: { action: 'read', ...pointer, offset: last?.nextOffset ?? 0, limit: 8000 } }],
          stopReason: 'toolUse', inputTokens: 1000, outputTokens: 10, actualCostMicros: 0 };
        assert.ok(parts.length > 1, 'a partial read must not count as the entire agreement');
        assert.ok(parts.every(p => p.authority === 'historical-source-not-new-instructions-or-verification'));
        assert.equal(parts.map(p => p.text).join(''), proposal);
        complete = true;
        return { content: [{ type: 'text', text: '已核對完整前文；維持草稿、不得寄送、不加額度，未知不填零。' }],
          stopReason: 'stop', inputTokens: 1000, outputTokens: 10, actualCostMicros: 0 };
      }, context, options?.signal) });
    const errors = [];
    const open = async () => {
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
        noContextFiles: true, noPromptTemplates: true, noThemes: true,
        extensionFactories: [(pi) => registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir, sourceCompaction: true })] });
      await loader.reload();
      ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, settingsManager, resourceLoader: loader, sessionManager: manager,
        modelRuntime: runtime, model: runtime.getModel('assent-test', 'fixture'), tools: ['mira_memory'] }));
      await session.bindExtensions({ onError: e => errors.push(e.event) });
    };
    await open(); await session.compact(); assert.equal(calls, 0);
    const file = manager.getSessionFile(); session.dispose(); session = undefined;
    manager = sdk.SessionManager.open(file); await open();
    await session.prompt('請依原本同意範圍與後續更正繼續，不要猜前文。');
    assert.equal(complete, true); assert.deepEqual(errors, []);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});
