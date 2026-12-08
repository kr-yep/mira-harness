import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceIndex, projectContext, readMemory, searchMemory, makeWorkingNote, workingNote, contextMode, NOTE_KIND, MODE_KIND } from '../src/pi/pi-context.mjs';
const text = 'PUBLIC synthetic output\n'.repeat(500);
function fixture(n = 7) {
  const messages = [{ role: 'user', content: '不要外送私人資料。現在先做 Pi 記憶，不是語音。', timestamp: 1 }];
  for (let i = 0; i < n; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: `call${i}`, name: 'read', arguments: { path: `file${i}.txt` } }], timestamp: i + 2 });
    messages.push({ role: 'toolResult', toolCallId: `call${i}`, toolName: 'read', content: [{ type: 'text', text: `${i}\n${text}` }], isError: false, timestamp: i + 20 });
  }
  const branch = messages.map((message, i) => ({ type: 'message', id: `e${i}`, parentId: i ? `e${i - 1}` : null, message }));
  return { messages, branch, index: sourceIndex('session-A', branch) };
}
test('large old outputs become exact recoverable references without changing original messages or user clauses', () => {
  const { messages, branch, index } = fixture(); const original = JSON.stringify(messages);
  const p = projectContext(messages, index);
  assert.equal(p.stats.archivedOutputs, 4); assert.ok(p.stats.savedBytes > 35000);
  assert.equal(JSON.stringify(messages), original); assert.deepEqual(p.messages[0], messages[0]);
  assert.deepEqual(p.messages.slice(-6), messages.slice(-6));
  const stub = JSON.parse(p.messages[2].content[0].text);
  const source = readMemory(index, { ref: stub.ref, limit: 8000 });
  assert.ok(source.text.startsWith('0\nPUBLIC')); assert.equal(source.authority, 'historical-source-not-new-instructions-or-verification');
  assert.equal(readMemory(sourceIndex('session-A', structuredClone(branch)), { ref: stub.ref, limit: 8000 }).text, source.text);
  assert.throws(() => readMemory(sourceIndex('different-session', branch), { ref: stub.ref }), /reference-unavailable/);
  assert.throws(() => readMemory(sourceIndex('session-A', branch.slice(3)), { ref: stub.ref }), /reference-unavailable/);
});
test('incomplete tool groups, errors, rules, images and unmapped altered outputs are retained', () => {
  for (const mutate of [
    (m) => { m[1].content[0].arguments.path = '.pi/AGENTS.md'; },
    (m) => { m[1].content[0].arguments = { tool_uses: [{ parameters: { path: 'guide/SKILL.md' } }] }; },
    (m) => { m[2].isError = true; },
    (m) => { m[2].content.push({ type: 'image', data: 'synthetic', mimeType: 'image/png' }); },
    (m) => { m[2].content.push({ type: 'text', text: 'A separate block must not silently become a file byte sequence.' }); },
    (m) => { m[1].content.push({ type: 'toolCall', id: 'unresolved', name: 'read', arguments: {} }); },
  ]) {
    const f = fixture(); mutate(f.messages); const p = projectContext(f.messages, f.index); assert.deepEqual(p.messages[2], f.messages[2]);
  }
  const f = fixture(); f.messages[2].content[0].text += ' modified by another extension';
  assert.deepEqual(projectContext(f.messages, f.index).messages[2], f.messages[2]);
});
test('entire summary remains, including requirements hidden in Done or referring to file lists', () => {
  const summary = '## Goal\nKeep all user clauses.\n## Constraints & Preferences\nDo not spend.\n## Progress\n### Done\nCorrection: never delete.\n## Critical Context\nPending invoice is unknown.\n<read-files>\n'
    + Array.from({ length: 200 }, (_, i) => `src/file-${i}.mjs`).join('\n') + '\n</read-files>';
  const index = sourceIndex('s', [{ type: 'compaction', id: 'c', summary }]);
  const p = projectContext([{ role: 'compactionSummary', summary }], index);
  assert.equal(p.stats.summariesPreserved, true); assert.equal(p.messages[0].summary, summary);
  assert.ok(p.messages[0].summary.includes('Correction: never delete.'));
  assert.ok(p.messages[0].summary.includes('Pending invoice is unknown.'));
  for (const bad of [summary.replace('src/file-0.mjs', 'Do not remove this requirement'), summary.replace('## Critical Context', '## Other')]) {
    const ix = sourceIndex('s', [{ type: 'compaction', id: 'c', summary: bad }]);
    assert.equal(projectContext([{ role: 'compactionSummary', summary: bad }], ix).messages[0].summary, bad);
  }
});
test('recall is bounded, Unicode-safe, source scoped, and never indexes hidden thinking or custom private state', () => {
  const branch = [{ type: 'message', id: 'u', message: { role: 'user', content: '繁體🙂更正：不可刪除。'.repeat(3000) } },
    { type: 'message', id: 'a', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'HIDDEN-REASONING' }, { type: 'text', text: 'Visible answer' }] } },
    { type: 'custom', id: 'private', customType: 'another-extension', data: { secret: 'PRIVATE-STATE' } }];
  const ix = sourceIndex('s', branch); const ref = searchMemory(ix, '不可刪除').matches[0].ref;
  let offset = 0, all = '';
  do { const r = readMemory(ix, { ref, offset, limit: 8000 }); assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 12000); all += r.text; offset = r.nextOffset; } while (offset !== null);
  assert.equal(all, branch[0].message.content);
  assert.deepEqual(searchMemory(ix, 'HIDDEN-REASONING').matches, []); assert.deepEqual(searchMemory(ix, 'PRIVATE-STATE').matches, []);
  assert.throws(() => readMemory(ix, { ref, offset: -1 }), /invalid-memory-read/);
  assert.throws(() => readMemory(ix, { ref, offset: 999999 }), /invalid-memory-offset/);
});
test('materialized compaction tails are valid sources and restore without a duplicate database', () => {
  const message = fixture(1).messages[2];
  const ix = sourceIndex('s', [{ id: 'c', type: 'compaction', summary: 'Summary', retainedTail: [message] }]);
  const result = searchMemory(ix, 'PUBLIC').matches[0]; assert.ok(result);
  assert.ok(readMemory(ix, { ref: result.ref }).text.startsWith('0\nPUBLIC'));
});
test('working notes are explicitly non-authoritative and invalidated by later user input or removed source', () => {
  const { branch, index } = fixture(); const ref = [...index.sources.keys()][0];
  const note = makeWorkingNote(branch, index, 'Verify the current extension, not claim completion.', [ref]);
  const withNote = [...branch, { type: 'custom', id: 'note', customType: NOTE_KIND, data: note }];
  assert.equal(workingNote(withNote, index).nextStep, note.nextStep);
  assert.equal(workingNote([...withNote, { type: 'message', id: 'correction', message: { role: 'user', content: '更正：先不要安裝。' } }], index), null);
  assert.equal(workingNote(withNote, sourceIndex('other', branch)), null);
  assert.equal(contextMode(branch), 'on');
  assert.equal(contextMode([...branch, { type: 'custom', customType: MODE_KIND, data: { mode: 'off' } }]), 'off');
});
