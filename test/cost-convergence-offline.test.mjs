import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mainInitialSystemMessages } from '../src/runtime/usage/main-request-budget.ts';
import { runOfflineMatrix, matrixCells, bootstrapTools, deltaTools } from '../qualification/lib/cost-convergence-offline.mjs';

const piAiPkg = JSON.parse(readFileSync(new URL('../package.json',import.meta.resolve('@earendil-works/pi-ai')),'utf8'));

test('offline cost convergence matrix execution and deterministic assertions', async (t) => {
  let fetchAttempts = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    fetchAttempts++;
    throw new Error('unexpected-test-fetch');
  };

  let run1, run2;
  try {
    run1 = await runOfflineMatrix();
    run2 = await runOfflineMatrix();
  } finally {
    globalThis.fetch = origFetch;
  }

  await t.test('zero network fetches, zero real inference, and installed SDK metadata verification', () => {
    assert.equal(fetchAttempts, 0);
    assert.equal(run1.globalZeroFetch, true);
    assert.equal(run1.globalZeroRealInference, true);
    assert.equal(run1.noSourceMutation, true);
    assert.equal(run1.fixtureClass, 'counterfactual-synthetic-tape');
    assert.equal(run1.sdkVersion, piAiPkg.version);
    assert.equal(run1.model.id, 'claude-opus-5-5');
    assert.equal(run1.model.provider, 'anthropic');
    assert.equal(run1.model.compat.supportsMidConvoSystemMessages,true);
    assert.equal(run1.model.compat.supportsMidConvoToolChanges,true);
    assert.equal(run1.model.compat.supportsMidConvoEffort,true);
  });

  await t.test('exact determinism across 2 independent runs', () => {
    assert.deepEqual(run1, run2);
  });

  await t.test('all 7 cells output >=10 generation points', () => {
    const expected = Object.keys(matrixCells);
    assert.equal(expected.length, 7);
    for (const key of expected) {
      assert.ok(run1.cells[key], `Cell ${key} missing`);
      assert.ok(run1.cells[key].generations.length >= 10, `Cell ${key} generations < 10`);
    }
  });

  await t.test('B3 maintains stable top system and tools hash across all generations including next input', () => {
    const b3 = run1.cells.B3;
    assert.equal(b3.allTopSystemToolsStable, true);
    const firstHash = b3.generations[0].topSystemToolsHash;
    for (const g of b3.generations) {
      assert.equal(g.topSystemToolsHash, firstHash);
    }
  });

  await t.test('B0 and B1 unhoisted baseline tool declarations grow 3 to 6', () => {
    const b0 = run1.cells.B0.generations;
    const b1 = run1.cells.B1.generations;
    assert.equal(b0[0].activeToolDeclarationsCount, 3);
    assert.equal(b0[1].activeToolDeclarationsCount, 6);
    assert.equal(b1[0].activeToolDeclarationsCount, 3);
    assert.equal(b1[1].activeToolDeclarationsCount, 6);
  });

  await t.test('B2 system changes across early generations due to moved ephemeral budget', () => {
    const b2 = run1.cells.B2.generations;
    assert.notEqual(b2[0].topSystemHash, b2[1].topSystemHash);
  });

  await t.test('B3 top tools stable and demonstrates native tool_addition delta expansion', () => {
    const b3 = run1.cells.B3.generations;
    assert.equal(b3[0].topToolsHash, b3[1].topToolsHash);
    assert.equal(b3[0].nativeToolAdditionCount, 0);
    assert.equal(b3[1].nativeToolAdditionCount, deltaTools.length);
  });

  await t.test('P0 vs B3 full vs projected sizes differ with protected/receipt invariants and exact recall', () => {
    const p0Final = run1.cells.P0.generations.at(-1);
    const b3Final = run1.cells.B3.generations.at(-1);
    assert.ok(p0Final.serializedSDKPayloadJsonBytes > b3Final.serializedSDKPayloadJsonBytes);
    assert.equal(p0Final.archivedOutputs, 0);
    assert.ok(b3Final.archivedOutputs > 0);
    assert.ok(run1.assertionSummary.protectionChecksPassed > 0);
    assert.ok(run1.assertionSummary.recallChecksPassed > 0);
  });

  await t.test('mainInitialSystemMessages validation enforces production baseline invariants', () => {
    assert.throws(() => mainInitialSystemMessages([]), /main-initial-system-baseline-missing/);
    assert.throws(() => mainInitialSystemMessages([{ role: 'user', content: 'test' }]), /main-initial-system-baseline-missing/);
    assert.throws(() => mainInitialSystemMessages([{ role: 'assistant', content: 'hi' }, { role: 'system', content: '' }]), /main-initial-system-baseline-missing/);
    // A baseline without a budget section is valid: a standing (unbounded) grant renders none.
    assert.doesNotThrow(() => mainInitialSystemMessages([
      { role: 'user', content: 'test' },
      { role: 'system', content: '', sections: {}, toolsAdded: bootstrapTools }
    ]));
    assert.throws(() => mainInitialSystemMessages([
      { role: 'user', content: 'test' },
      { role: 'system', content: '', sections: { main_request_budget: 'b' }, toolsAdded: [] }
    ]), /main-initial-system-baseline-missing/);
    assert.throws(() => mainInitialSystemMessages([
      { role: 'user', content: 'test' },
      { role: 'system', content: '', sections: { main_request_budget: 'b' }, toolsAdded: bootstrapTools, toolsRemoved: [{ name: 'rem' }] }
    ]), /main-initial-system-baseline-missing/);
  });
});
