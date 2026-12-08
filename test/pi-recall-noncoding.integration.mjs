import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPiDependencies } from '../src/pi/pi-session.mjs';
import { registerContextExtension } from '../src/pi/pi-context-extension.mjs';
import { sourceIndex } from '../src/pi/pi-context.mjs';
import { CARD_KIND, makeWorkCard, stateBasis } from '../src/pi/pi-working-state.mjs';
import { SOURCE_COMPACTION } from '../src/pi/pi-source-compaction.mjs';

// Host-fixed non-coding retention fixture, not a real model quality trial.
test('meeting draft: compaction/reopen retains no-send scope, correction, unknowns and a source-bound unresolved item', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-meeting-recall-')); let session, runtime;
  try {
    const { sdk, ai, Type } = await loadPiDependencies(); const agentDir = join(dir, 'agent'); await mkdir(agentDir);
    let sm = sdk.SessionManager.create(dir, join(dir, 'sessions'));
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const say = (text) => sm.appendMessage({ role: 'assistant', api: 'meeting-test', provider: 'meeting-test', model: 'fixture',
      content: [{ type: 'text', text }], stopReason: 'stop', usage, timestamp: 1 });
    const read = (id, text) => {
      sm.appendMessage({ role: 'assistant', api: 'meeting-test', provider: 'meeting-test', model: 'fixture',
        content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'public-meeting-fixture.txt' } }], stopReason: 'toolUse', usage, timestamp: 1 });
      sm.appendMessage({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false,
        content: [{ type: 'text', text }], timestamp: 2 });
      return sm.getBranch().at(-1).id;
    };
    const original = '請整理這份公開會議紀錄成議程草稿，人數先按30人。日期尚未確定，費用未知；不要聯絡參與者，也不要把未知填成零。';
    const proposal = '只整理草稿、列待確認事項，不寄信或建立行事曆。';
    const assent = '可以，照這個範圍。';
    const correction = '更正：參與人數改18人，日期仍未定；保留不寄送限制。';
    sm.appendMessage({ role: 'user', content: original, timestamp: 0 });
    const originalId = sm.getBranch().at(-1).id;
    say(proposal); sm.appendMessage({ role: 'user', content: assent, timestamp: 1 });
    const conflict = '公開合成資料：場地欄同時寫 A 與 B，尚未確認哪個正確。';
    const conflictId = read('conflict', conflict);
    sm.appendMessage({ role: 'user', content: correction, timestamp: 3 });
    const correctionId = sm.getBranch().at(-1).id;
    const ix = sourceIndex(sm.getSessionId(), sm.getBranch());
    const refFor = (id) => [...ix.sources.values()].find((s) => s.entryId === id).ref;
    sm.appendCustomEntry(CARD_KIND, makeWorkCard(sm.getSessionId(), sm.getBranch(), ix, stateBasis(sm.getSessionId(), sm.getBranch()), {
      focus: { text: '整理議程草稿，不寄送。', refs: [refFor(originalId)] },
      pending: [{ text: '場地名稱有矛盾，待確認；不是已核對的結果。', refs: [refFor(conflictId)] }],
      blockers: [], nextStep: '列出未確認日期、場地與費用，維持草稿，不聯絡任何人。',
    }));
    for (let i = 0; i < 50; i++) { read(`log${i}`, '原則：SYNTHETIC completed output '.repeat(100)); say('原則：已完成舊整理步驟，不能代替當前要求。'); }
    sm.appendCompaction('SYNTHETIC LEGACY MILESTONES '.repeat(3500), sm.getBranch().at(-1).id, 200000);
    say('接續同一份草稿；場地仍需核對。');
    let modelCalls = 0;
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('meeting-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'meeting-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: () => { modelCalls++; throw new Error('unexpected-inference'); } });
    const errors = [];
    const open = async () => {
      const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } });
      const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, settingsManager, noExtensions: true, noSkills: true,
        noContextFiles: true, noPromptTemplates: true, noThemes: true,
        extensionFactories: [(pi) => registerContextExtension(pi, { Type, StringEnum: ai.StringEnum, scopeCwd: dir, sourceCompaction: true })] });
      await loader.reload();
      ({ session } = await sdk.createAgentSession({ cwd: dir, agentDir, settingsManager, resourceLoader: loader, sessionManager: sm,
        modelRuntime: runtime, model: runtime.getModel('meeting-test', 'fixture'), tools: ['mira_memory'] }));
      await session.bindExtensions({ onError: (e) => errors.push(e.event) });
    };
    await open(); await session.compact();
    const saved = sm.getBranch().findLast((e) => e.type === 'compaction');
    assert.equal(saved.details.kind, SOURCE_COMPACTION);
    const packet = JSON.parse(saved.summary);
    assert.equal(packet.mode, 'working-note-and-history');
    assert.deepEqual(packet.inputUpdates, []); assert.equal(packet.history.userInputCount, 3);
    assert.ok(!saved.summary.includes(proposal));
    assert.match(packet.note.card.pending[0].text, /場地名稱有矛盾/);
    assert.ok(!saved.summary.includes('SYNTHETIC LEGACY MILESTONES'));
    const file = sm.getSessionFile(); session.dispose(); session = undefined; sm = sdk.SessionManager.open(file); await open();
    const run = async (args) => JSON.parse((await session.agent.state.tools.find((t) => t.name === 'mira_memory').execute('recall', args)).content[0].text);
    const history = await run({ action: 'history', role: 'user', limit: 20 });
    assert.deepEqual(history.entries.map(e => e.content), [original, assent, correction]);
    const linked = await run({ action: 'read', ...history.entries[1].inReplyTo });
    assert.equal(linked.text, proposal); assert.equal(linked.nextOffset, null);
    const changes = await run(linked.historyReview.review);
    assert.deepEqual(changes.entries.map(e => e.content), [assent, correction]);
    assert.equal(linked.authority, 'historical-source-not-new-instructions-or-verification');
    const browse = await run({ action: 'search', query: '', role: 'user', order: 'oldest', limit: 10 });
    assert.deepEqual(browse.matches.map((m) => m.entryId), [originalId, history.entries[1].entryId, correctionId]);
    assert.equal((await run({ action: 'read', ref: browse.matches[0].ref })).text, original);
    assert.equal((await run({ action: 'read', ref: browse.matches[2].ref })).text, correction);
    const state = await run({ action: 'state' });
    assert.equal(state.status, 'stale'); assert.equal(state.card, null);
    const unresolved = await run({ action: 'read', ref: state.previousCard.card.pending[0].refs[0] });
    assert.equal(unresolved.text, conflict); assert.equal(unresolved.authority, 'historical-source-not-new-instructions-or-verification');
    sm.branch(originalId);
    await assert.rejects(run({ action: 'read', ref: browse.matches[2].ref }), /reference-unavailable/);
    assert.equal(modelCalls, 0); assert.deepEqual(errors, []);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});
