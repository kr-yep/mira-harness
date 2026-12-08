import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadPiDependencies } from '../src/pi/pi-session.mjs';
import { CONTEXT_BUILD } from '../src/pi/pi-context-status.mjs';
import { SOURCE_COMPACTION } from '../src/pi/pi-source-compaction.mjs';
import { installContextShim } from '../scripts/install-pi-context.mjs';

// Exercise the real discovery shim and AgentSession.reload IN ONE PROCESS.
// A clean loader/process would miss the native ESM cache regression.
test('same-session reload upgrades a previously cached module graph and does not retain broken old tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-reload-integration-')); let session, runtime;
  try {
    const root = join(dir, 'project'), agentDir = join(dir, 'agent');
    await mkdir(join(root, 'src'), { recursive: true }); await mkdir(join(root, 'extensions'));
    for (const name of ['pi-context', 'pi-context-extension', 'pi-context-status', 'pi-source-compaction', 'pi-working-state', 'pi-history'])
      await copyFile(new URL(`../src/${name}.mjs`, import.meta.url), join(root, 'src', `${name}.mjs`));
    const entry = join(root, 'extensions/mira-context.ts'), statusFile = join(root, 'src/pi/pi-context-status.mjs');
    const fixedEntry = await readFile(new URL('../extensions/mira-context.ts', import.meta.url), 'utf8');
    const statusSource = await readFile(statusFile, 'utf8');
    assert.ok(statusSource.includes(`'${CONTEXT_BUILD}'`));
    const setBuild = async (build) => writeFile(statusFile, statusSource.replace(`'${CONTEXT_BUILD}'`, JSON.stringify(build)));
    await setBuild('reload-probe/old');
    await writeFile(entry, `import {Type} from 'typebox'; import {StringEnum} from '@earendil-works/pi-ai';
import {registerContextExtension} from '../src/pi/pi-context-extension.mjs';
export default function(pi) { registerContextExtension(pi, {Type, StringEnum, sourceCompaction:true}); }`);
    await installContextShim({ root, agentDir, action: 'install' });
    const { sdk, ai } = await loadPiDependencies(); let modelCalls = 0;
    runtime = await sdk.ModelRuntime.create({ credentials: new ai.InMemoryCredentialStore(), modelsPath: null,
      modelsStorePath: join(agentDir, 'models.json'), allowModelNetwork: false });
    runtime.registerProvider('reload-test', { apiKey: 'fake-only', baseUrl: 'https://offline.invalid', api: 'reload-test',
      models: [{ id: 'fixture', name: 'fixture', reasoning: false, input: ['text'], contextWindow: 300000, maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple: () => { modelCalls++; throw new Error('unexpected-inference'); } });
    const sm = sdk.SessionManager.create(root, join(dir, 'sessions'));
    const original = 'Only public synthetic work. No extra spending or private access.';
    sm.appendMessage({ role: 'user', content: original, timestamp: 0 });
    sm.appendMessage({ role: 'assistant', api: 'reload-test', provider: 'reload-test', model: 'fixture', timestamp: 1,
      content: [{ type: 'text', text: 'Pending: verify the same source after reload.' }], stopReason: 'stop',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } });
    const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager,
      noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true });
    await loader.reload(); assert.equal(loader.getExtensions().errors.length, 0);
    ({ session } = await sdk.createAgentSession({ cwd: root, agentDir, settingsManager, resourceLoader: loader,
      sessionManager: sm, modelRuntime: runtime, model: runtime.getModel('reload-test', 'fixture'), tools: ['mira_memory'] }));
    const errors = []; await session.bindExtensions({ onError: (e) => errors.push(e.event) });
    const sessionId = session.sessionId;
    const status = async () => {
      const tool = session.agent.state.tools.find((t) => t.name === 'mira_memory');
      assert.ok(tool); return JSON.parse((await tool.execute('status', { action: 'status' })).content[0].text);
    };
    assert.equal((await status()).build, 'reload-probe/old');
    await setBuild('reload-probe/new');
    await session.reload();
    assert.equal((await status()).build, 'reload-probe/old', 'reproduces the old static-import bug');
    await writeFile(entry, fixedEntry);
    await session.reload();
    assert.equal((await status()).build, 'reload-probe/new');
    await setBuild('reload-probe/next');
    await session.reload();
    assert.equal((await status()).build, 'reload-probe/next', 'deep dependency refreshes without modifying the entry again');
    assert.equal(session.sessionId, sessionId);
    await session.compact();
    const evidence = await status();
    assert.equal(evidence.saved.lastCompaction.engine, SOURCE_COMPACTION);
    const saved = sm.getBranch().findLast((e) => e.type === 'compaction');
    assert.equal(JSON.parse(saved.summary).inputUpdates[0].content, original);
    assert.equal(modelCalls, 0); assert.deepEqual(errors, []);
    await writeFile(statusFile, 'export const invalid = ;');
    await session.reload();
    assert.equal(loader.getExtensions().errors.length, 1);
    assert.ok(!session.getActiveToolNames().includes('mira_memory'), 'load errors must not silently retain the old tool');
    assert.equal(modelCalls, 0);
  } finally { session?.dispose(); runtime?.dispose?.(); await rm(dir, { recursive: true, force: true }); }
});
