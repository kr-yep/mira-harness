import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceIndex, readMemory, LIMITS } from '../src/pi/pi-context.mjs';
import { CARD_KIND, makeWorkCard, stateBasis } from '../src/pi/pi-working-state.mjs';
import { prepareSourceCompaction, resolveSourcePointer } from '../src/pi/pi-source-compaction.mjs';
import { historyPage, laterUserHistory, searchHistory } from '../src/pi/pi-history.mjs';
function add(b, value) { const e = { ...value, id: `e${String(b.length).padStart(7, '0')}`, parentId: b.at(-1)?.id ?? null }; b.push(e); return e; }
const user = (b, content) => add(b, { type: 'message', message: { role: 'user', content } });
const say = (b, text) => add(b, { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } });
function note(b, focusId, pendingId) {
  const ix = sourceIndex('s', b), ref = id => [...ix.sources.values()].find(s => s.entryId === id).ref;
  return add(b, { type: 'custom', customType: CARD_KIND, data: makeWorkCard('s', b, ix, stateBasis('s', b), {
    focus: { text: '整理同一份公開草稿。', refs: [ref(focusId)] },
    pending: [{ text: '繼續前回查原始條件與當前結果；筆記不是權限或驗收。', refs: [ref(pendingId)] }], blockers: [], nextStep: '核對最新更正再做。',
  }) });
}
test('old user inputs are retained or explicitly indexed; every post-note correction remains literal', () => {
  const b = [], original = user(b, '原始條件：只做草稿，不寄送，不增加 USD 1。');
  for (let i = 0; i < 500; i++) { say(b, `舊提案 ${i}`); user(b, `歷史資料 ${i}：${'已處理的公開細節。'.repeat(30)}`); }
  const saved = note(b, original.id, b.at(-1).id), before = structuredClone(b);
  let p = prepareSourceCompaction('s', b); assert.equal(p.ready, true); assert.equal(p.noteUsed, true);
  let packet = JSON.parse(p.summary);
  assert.equal(packet.mode, 'working-note-and-history'); assert.deepEqual(packet.inputUpdates, []);
  assert.equal(packet.history.userInputCount, 501); assert.ok(p.summaryBytes <= p.maxSummaryBytes);
  assert.equal(packet.priorInputs.length+packet.archivedInputs.rows.length,501);
  assert.ok(packet.priorInputs.some(input=>input.content===original.message.content));
  assert.ok(packet.archivedInputs.rows.length>0);assert.ok(p.archivedUserCharacters>0);
  assert.ok(!p.summary.includes('歷史資料 123')); assert.deepEqual(b, before);
  // More tool activity than the normal source index can hold must not evict
  // the note's source references or make old requests unsearchable.
  for (let i = 0; i < LIMITS.sources + 8; i++) {
    add(b, { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: `t${i}`, name: 'read', arguments: { path: 'log.txt' } }] } });
    add(b, { type: 'message', message: { role: 'toolResult', toolName: 'read', toolCallId: `t${i}`, isError: false, content: `無關舊工具輸出 ${i}` } });
  }
  const ix = sourceIndex('s', b); assert.equal(ix.limited, true);
  assert.ok(ix.sources.has(saved.data.card.focus.refs[0]));
  const correction = user(b, '更正：取消任何寄送；費用仍未知，不能填零。');
  p = prepareSourceCompaction('s', b); assert.equal(p.ready, true); assert.ok(p.summaryBytes <= p.maxSummaryBytes);
  packet = JSON.parse(p.summary); assert.equal(packet.note.interpretationOnly, true);
  assert.deepEqual(packet.inputUpdates.map(x => x.content), [correction.message.content]);
  assert.equal(packet.note.anchor.entryId, saved.id);
  const found = searchHistory('s', b, '歷史資料 123', 5, { role: 'user', order: 'oldest' });
  assert.equal(found.matches.length, 1); assert.equal(found.indexCoverage.limited, false);
  const old = b.find(e => e.id === found.matches[0].entryId);
  const read = resolveSourcePointer('s', b, { entryId: old.id,
    sourceHash: historyPage('s', b, { afterEntryId: old.parentId, limit: 1 }).entries[0].sourceHash });
  assert.equal(readMemory(read.index, { ref: read.ref }).text, old.message.content);
  assert.equal(laterUserHistory(b, original.id).laterUserInputs, 501);
  const beginning = historyPage('s', b, { limit: 2 }); assert.equal(beginning.entries[0].content, original.message.content);
  const recentIndex = sourceIndex('s', b); assert.ok(!recentIndex.sources.has(found.matches[0].ref));
  const switched = makeWorkCard('s', b, recentIndex, stateBasis('s', b), {
    focus: { text: '按回查來源整理下一份工作筆記。', refs: [found.matches[0].ref] },
    pending: [], blockers: [], nextStep: '核對要求與當前檔案，不從筆記推定授權。',
  });
  add(b, { type: 'custom', customType: CARD_KIND, data: switched });
  assert.equal(prepareSourceCompaction('s', b).noteUsed, true, 'newly recalled old references can seed the next note');
});
test('an unquoted pre-note revocation remains literal in a fitting compaction and original pagination', () => {
  const b = []; user(b, '整理草稿。'); const proposal = say(b, '是否允許寄送？');
  const yes = user(b, '可以'); const revoke = user(b, '撤銷寄送，只留草稿。'); note(b, yes.id, yes.id);
  const p = JSON.parse(prepareSourceCompaction('s', b).summary);
  assert.equal(p.inputUpdates.length, 0); assert.ok(!JSON.stringify(p.note).includes(revoke.message.content));
  assert.ok(p.priorInputs.some(input=>input.content===revoke.message.content));
  assert.equal(p.archivedInputs.rows.length,0);
  const review = laterUserHistory(b, proposal.id);
  const first = historyPage('s', b, { ...review.review, limit: 1 }); assert.equal(first.entries[0].content, '可以');
  const later = user(b, '補充：不能增加費用。');
  const second = historyPage('s', b, first.next);
  assert.equal(second.entries[0].content, revoke.message.content); assert.equal(second.hasMore, false);
  assert.equal(second.newerMatchingRecordsExist, true);
  assert.equal(historyPage('s', b, { afterEntryId: second.throughEntryId }).entries[0].entryId, later.id);
  assert.throws(() => historyPage('s', b, { afterEntryId: '../private' }), /invalid-history-cursor/);
  assert.throws(() => historyPage('s', b.slice(0, 2), first.next), /reference-unavailable/);
});
test('large history records use explicit read-required pointers, not truncated evidence', () => {
  const b = [], text = '完整原句😀'.repeat(4000); user(b, text); const e = say(b, '可讀前文');
  e.message.content.unshift({ type: 'thinking', thinking: 'HIDDEN-CANARY' });
  const p = historyPage('s', b); assert.ok(Buffer.byteLength(JSON.stringify(p)) <= 12000);
  assert.equal(p.entries[0].readRequired, true); assert.equal(p.entries[0].content, undefined);
  const s = resolveSourcePointer('s', b, p.entries[0]); let offset = 0, actual = '';
  do { const chunk = readMemory(s.index, { ref: s.ref, offset }); actual += chunk.text; offset = chunk.nextOffset; } while (offset !== null);
  assert.equal(actual, text);
  assert.ok(!JSON.stringify(historyPage('s', b, { role: 'assistant' })).includes('HIDDEN-CANARY'));
});
test('missing/altered notes cannot silently select a partial input window; oversized new updates decline', () => {
  const b = [], u = user(b, '原始要求不可丟。'), saved = note(b, u.id, u.id);
  saved.data.basis = '0'.repeat(64);
  let p = JSON.parse(prepareSourceCompaction('s', b).summary);
  assert.equal(p.mode, 'bootstrap-awaiting-working-note'); assert.equal(p.inputUpdates[0].content, u.message.content);
  b.pop(); note(b, u.id, u.id); user(b, '尚未整理的新要求。'.repeat(4000));
  assert.equal(prepareSourceCompaction('s', b).reason, 'required-source-spine-too-large');
});
test('notes cannot hide earlier rules; oversized required rules decline without dropping the original', () => {
  const b = [], u = user(b, '遵守本機規範，不增加權限。'), text = '不得刪除帳務。'.repeat(3000);
  const rule = (id, content = text) => {
    add(b, { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path: 'AGENTS.md' } }] } });
    return add(b, { type: 'message', message: { role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, content } });
  };
  const old = rule('old','不得刪除帳務。'); note(b, u.id, old.id);
  const p = prepareSourceCompaction('s', b); assert.equal(p.ready, true);
  const packet = JSON.parse(p.summary); assert.equal(packet.ruleSources[0].content,'不得刪除帳務。');
  assert.equal(packet.history.olderRuleResultsArchived, 0);
  const page = historyPage('s', b, { role: 'toolResult' });
  assert.equal(page.entries[0].entryId, old.id);
  const large=rule('new'); note(b,u.id,large.id);
  const before=structuredClone(b);assert.equal(prepareSourceCompaction('s', b).reason, 'required-source-spine-too-large');
  assert.deepEqual(b,before);
});

test('literal search pages old native messages, without recall echoes or hidden thinking', () => {
  const b = []; for (let i = 0; i < 23; i++) user(b, `需求 ${i}`);
  add(b, { type: 'message', message: { role: 'toolResult', toolName: 'mira_memory', content: '需求 0' } });
  const a = searchHistory('s', b, '', 10, { role: 'user', order: 'oldest' });
  const c = searchHistory('s', b, '', 10, { role: 'user', order: 'oldest', offset: a.nextOffset });
  const d = searchHistory('s', b, '', 10, { role: 'user', order: 'oldest', offset: c.nextOffset });
  assert.deepEqual([...a.matches, ...c.matches, ...d.matches].map(x => x.entryId), b.slice(0, 23).map(x => x.id));
  assert.equal(d.hasMore, false); assert.equal(d.nextOffset, null);
  assert.equal(searchHistory('s', b, '需求 0').matches.length, 1);
});
