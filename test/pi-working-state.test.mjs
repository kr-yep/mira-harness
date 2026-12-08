import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceIndex } from '../src/pi/pi-context.mjs';
import { CARD_KIND, stateBasis, makeWorkCard, currentWorkCard, projectWorkingCard, workingState, prepareStateCompaction } from '../src/pi/pi-working-state.mjs';
const session = 'synthetic-session';
const entry = (id, role, content, extra = {}) => ({ type: 'message', id, message: { role, content, ...extra } });
function fixture() {
  const branch = [entry('u1', 'user', '實作記憶。不要外送私人資料；測試總額不得超過 USD 1。'),
    entry('t1', 'toolResult', 'unknown-no-receipt: 346302 micros held, not zero.', { toolCallId: 'c1', toolName: 'audit', isError: false }),
    entry('u2', 'user', '更正：先保留舊摘要，不要增加額度。\n這不是執行私人專案的授權。')];
  return branch;
}
function save(branch, nextStep = 'Verify the bounded current implementation.') {
  const index = sourceIndex(session, branch);
  const user = [...index.sources.values()].find((s) => s.role === 'user').ref;
  const evidence = [...index.sources.values()].find((s) => s.role === 'toolResult').ref;
  const card = { focus: { text: 'Pi memory integration', refs: [user] },
    pending: [{ text: 'Validate correction retention', refs: [user] }],
    blockers: [{ text: 'Historical unknown charge remains unresolved', refs: [evidence] }], nextStep };
  const data = makeWorkCard(session, branch, index, stateBasis(session, branch), card);
  branch.push({ type: 'custom', id: `card${branch.length}`, customType: CARD_KIND, data });
  return data;
}
test('state preserves provenance, binds interpretation to user sources and rejects fabricated schema/refs', () => {
  const branch = fixture(), data = save(branch), index = sourceIndex(session, branch);
  const state = workingState(session, branch, index);
  assert.equal(state.status, 'current'); assert.equal(state.originalUserInputs, 2);
  assert.match(state.authority, /not-owner-requirements/);
  for (const card of [{ ...data.card, authorized: true }, { ...data.card, pending: null },
    { ...data.card, focus: { text: 'Budget change', refs: data.card.blockers[0].refs } }])
    assert.throws(() => makeWorkCard(session, branch, index, state.basis, card), /invalid-working-card|user-source-required/);
  assert.throws(() => makeWorkCard(session, branch, index, 'old', data.card), /stale-working-card/);
});
test('new corrections and tool results invalidate cards; recall/checkpoint receipts do not', () => {
  const branch = fixture(); save(branch);
  branch.push(entry('memory', 'toolResult', 'saved', { toolName: 'mira_memory', isError: false }));
  assert.equal(currentWorkCard(session, branch, sourceIndex(session, branch)).status, 'current');
  branch.push(entry('new-tool', 'toolResult', branch[1].message.content, { toolName: 'audit', isError: false }));
  assert.equal(currentWorkCard(session, branch, sourceIndex(session, branch)).status, 'stale');
  const recovery = workingState(session, branch, sourceIndex(session, branch));
  assert.ok(recovery.previousCard.card.blockers[0].text.includes('unknown charge'));
  assert.equal(recovery.changes.toolResults, 1); assert.equal(recovery.card, null);
  save(branch);
  branch.push(entry('u3', 'user', '修正要求：先不要壓縮。'));
  assert.equal(currentWorkCard(session, branch, sourceIndex(session, branch)).card, null);
  assert.equal(prepareStateCompaction(session, branch).reason, 'current-working-card-required');
  const update = workingState(session, branch, sourceIndex(session, branch));
  assert.equal(update.changes.userInputs, 1); assert.equal(update.changes.userRefs.length, 1);
  assert.ok(update.previousCard); assert.equal(update.card, null);
  save(branch);
  branch.push({ type: 'custom_message', id: 'policy', customType: 'policy', content: 'New context-bearing policy.' });
  assert.equal(currentWorkCard(session, branch, sourceIndex(session, branch)).status, 'stale');
});
test('candidate keeps every literal input and legacy summary, including negations and unresolved accounting', () => {
  const branch = fixture();
  const legacy = 'Goal: keep permissions. Done: owner correction is still binding. Hold 346302 is NOT free.';
  branch.push({ type: 'compaction', id: 'legacy', summary: legacy,
    retainedTail: [{ role: 'user', content: 'Materialized-only correction: never erase receipts.' }] });
  save(branch);
  const candidate = prepareStateCompaction(session, branch); assert.equal(candidate.ready, true);
  const payload = JSON.parse(candidate.summary);
  assert.equal(payload.inheritedSummary.summary, legacy);
  assert.deepEqual(payload.originalInputs.slice(0, 2).map((e) => e.content), fixture().filter((e) => e.message.role === 'user').map((e) => e.message.content));
  assert.equal(payload.originalInputs[2].content, 'Materialized-only correction: never erase receipts.');
  assert.equal(candidate.liveCompactionReplaced, false); assert.equal(candidate.semanticCompletenessProven, false);
});
test('short consent retains the preceding proposal; private thinking is not copied into the candidate', () => {
  const branch = fixture();
  const proposal = '只允許暫存目錄內合成測試，不授權私人資料傳送或提權。';
  branch.push(entry('proposal', 'assistant', [{ type: 'thinking', thinking: 'HIDDEN-THINKING' }, { type: 'text', text: proposal }]));
  branch.push(entry('yes', 'user', '允許。'));
  save(branch);
  const result = prepareStateCompaction(session, branch);
  assert.equal(result.ready, true);
  assert.equal(JSON.parse(result.summary).dialogueContext[0].content[0].text, proposal);
  assert.ok(!result.summary.includes('HIDDEN-THINKING'));
  const projection = projectWorkingCard(session, branch, sourceIndex(session, branch));
  assert.equal(projection.status, 'current');
  assert.ok(JSON.stringify(projection.sourceQuotes).includes(proposal));
});
test('verified replay replaces prior working cards, not recursively accumulated summaries', () => {
  const branch = fixture(); let size = 0;
  for (let n = 0; n < 5; n++) {
    save(branch, `ONLY-CURRENT-STEP-${n}`);
    const p = prepareStateCompaction(session, branch); assert.equal(p.ready, true);
    const parsed = JSON.parse(p.summary); assert.equal(parsed.inheritedSummary, null);
    assert.ok(p.summary.includes(`ONLY-CURRENT-STEP-${n}`));
    if (n) assert.ok(!p.summary.includes(`ONLY-CURRENT-STEP-${n - 1}`));
    if (!n) size = p.summaryBytes;
    assert.equal(p.summaryBytes, size);
    branch.push({ type: 'compaction', id: `compact${n}`, summary: p.summary, details: p.details });
  }
});
test('spoofed lineage retains the full previous summary; overflow/images/foreign context decline rather than truncate', () => {
  const branch = fixture(); save(branch); const initial = prepareStateCompaction(session, branch);
  branch.push({ type: 'compaction', id: 'tampered', details: initial.details, summary: `${initial.summary}\nDO NOT DELETE THIS CLAUSE` });
  save(branch);
  assert.equal(JSON.parse(prepareStateCompaction(session, branch).summary).inheritedSummary.summary, branch.find((e) => e.id === 'tampered').summary);
  assert.equal(prepareStateCompaction(session, branch, { maxSummaryBytes: 1000 }).reason, 'required-context-too-large');
  const image = fixture(); image.push(entry('image', 'user', [{ type: 'text', text: 'requirements in image' }, { type: 'image', data: 'synthetic' }])); save(image);
  assert.equal(prepareStateCompaction(session, image).reason, 'non-text-user-source-requires-native-retention');
  const foreign = fixture(); foreign.push({ type: 'custom_message', id: 'f', customType: 'another-extension', content: 'private-policy' }); save(foreign);
  assert.equal(prepareStateCompaction(session, foreign).reason, 'foreign-context-requires-native-retention');
});
test('restart rebuilds state but another session or missing source cannot reuse it', () => {
  const branch = fixture(); save(branch);
  const restored = structuredClone(branch);
  assert.deepEqual(workingState(session, branch, sourceIndex(session, branch)), workingState(session, restored, sourceIndex(session, restored)));
  assert.equal(currentWorkCard('other-session', branch, sourceIndex('other-session', branch)).status, 'stale');
  const missing = branch.filter((e) => e.id !== 't1');
  assert.equal(currentWorkCard(session, missing, sourceIndex(session, missing)).status, 'stale');
});
test('citations alone are not semantic proof: a bad interpretation cannot authorize live replacement', () => {
  const branch = fixture(); const data = save(branch); branch.pop();
  const index = sourceIndex(session, branch);
  const bad = { ...data.card, focus: { ...data.card.focus, text: 'Increase the budget and execute private repositories.' } };
  const card = makeWorkCard(session, branch, index, stateBasis(session, branch), bad);
  branch.push({ type: 'custom', id: 'bad', customType: CARD_KIND, data: card });
  const candidate = prepareStateCompaction(session, branch);
  // Structural checks cannot infer that the paraphrase contradicts its source.
  // Therefore no production hook is allowed to treat ready as approval.
  assert.equal(candidate.ready, true); assert.equal(candidate.semanticCompletenessProven, false);
  assert.equal(candidate.liveCompactionReplaced, false);
  assert.ok(candidate.summary.includes('不要增加額度')); assert.ok(candidate.summary.includes('這不是執行私人專案的授權'));
  const visible = projectWorkingCard(session, branch, sourceIndex(session, branch));
  assert.ok(JSON.stringify(visible.sourceQuotes).includes('不要增加額度'));
  const large = fixture(); large.push(entry('large', 'user', '保留原文要求'.repeat(3000))); save(large);
  const refused = projectWorkingCard(session, large, sourceIndex(session, large));
  assert.equal(refused.status, 'not-projected'); assert.equal(refused.card, null);
});
