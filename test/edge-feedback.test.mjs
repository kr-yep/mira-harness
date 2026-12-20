import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { edgeFeedback } from '../src/runtime/delegation/edge-feedback.ts';

const openai = { route: 'pi-agent', model: 'openai-codex/gpt-6.1-sol:medium' };
const gemini = { route: 'agy', model: 'gemini-4-neon-high' };
const taskType = 'bulk-extract';
const tasks = [taskType];
const measured = (candidate, wallMs, tokens) => [1, 2, 3].map(id => ({
  ...candidate, taskType, id: 'case-' + id, passed: true, wallMs, tokens,
}));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'edge-feedback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'edge-feedback.json');
  return {
    save(samples, enabled = true) { writeFileSync(path, JSON.stringify({ enabled, samples })); },
    read(candidates = [openai, gemini],quota) { return edgeFeedback(path, candidates, tasks,quota); },
  };
}

test('matched verified results recommend a currently available exact model with the measured tradeoff', t => {
  const f = fixture(t);
  assert.equal(f.read(), undefined);
  f.save([...measured(openai, 3000, 1600), ...measured(gemini, 2100, 1300)]);
  const advice = f.read().tasks[0];
  assert.deepEqual(advice.recommended, gemini);
  assert.equal(advice.matchedCases, 3);
  assert.equal(advice.comparisons[1].medianTokens, 1300);
  assert.equal(f.read([openai]).tasks[0].state, 'insufficient-matched-evidence');
  f.save([], false);
  assert.equal(f.read(), undefined);
});

test('low quota shifts comparable work only when measured quality holds',t=>{
  const f=fixture(t);
  const slower=measured(gemini,5000,1500);
  f.save([...measured(openai,3000,1000),...slower]);
  const quota={'pi-agent':4,agy:60};
  assert.deepEqual(f.read(undefined,quota).tasks[0].recommended,gemini);
  assert.deepEqual(f.read(undefined,{...quota,agy:8}).tasks[0].recommended,openai);
  slower[1].passed=false;
  f.save([...measured(openai,3000,1000),...slower]);
  assert.deepEqual(f.read(undefined,quota).tasks[0].recommended,openai);
});

test('a faster model that fails an otherwise passed case is never recommended', t => {
  const f = fixture(t);
  const fast = measured(gemini, 800, 500);
  fast[0].passed = false;
  f.save([...measured(openai, 3000, 1600), ...fast]);
  assert.deepEqual(f.read().tasks[0].recommended, openai);
});

test('cohort mismatch and ambiguous tradeoffs preserve the existing route by withholding a recommendation', t => {
  const f = fixture(t);
  const cheaper = measured(gemini, 5000, 1100);
  cheaper[2].id = 'other-case';
  f.save([...measured(openai, 3000, 1600), ...cheaper]);
  assert.equal(f.read().tasks[0].state, 'insufficient-matched-evidence');
  cheaper[2].id = 'case-3';
  f.save([...measured(openai, 3000, 1600), ...cheaper]);
  assert.equal(f.read().tasks[0].state, 'no-clear-winner');
  assert.deepEqual(f.read().tasks[0].whenSpeedRequested, [openai]);
  assert.deepEqual(f.read().tasks[0].whenTokenSavingsRequested, [gemini]);
  cheaper[1].passed = false;
  f.save([...measured(openai, 3000, 1600), ...cheaper]);
  assert.equal(f.read().tasks[0].whenTokenSavingsRequested, undefined);
});

test('repeated case rows cannot inflate the evidence and prompt data is never exposed', t => {
  const f = fixture(t);
  const entries = measured(openai, 3000, 1600);
  f.save([...entries, ...entries]);
  assert.equal(f.read().state, 'invalid-evidence');
  f.save([...entries.map(s => ({ ...s, prompt: 'secret content' })), ...measured(gemini, 2100, 1300)]);
  assert.doesNotMatch(JSON.stringify(f.read()), /secret content|case-1/);
});
