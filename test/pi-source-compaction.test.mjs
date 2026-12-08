import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSourceCompaction, resolveSourcePointer, sourceHash } from '../src/pi/pi-source-compaction.mjs';
import { readMemory, LIMITS } from '../src/pi/pi-context.mjs';
function append(branch, value) {
  const e = { ...value, id: `e${String(branch.length).padStart(7, '0')}`, parentId: branch.at(-1)?.id ?? null };
  branch.push(e); return e;
}
const message = (branch, role, content, extra = {}) => append(branch, { type: 'message', message: { role, content, ...extra } });
function fixture() {
  const b = [];
  message(b, 'user', '實作 Mira。不要外送私人資料，不得增加 USD 1 測試額度。');
  message(b, 'assistant', [{ type: 'text', text: '只做暫存目錄內的合成 Windows 實驗，不提權、不執行模型任意 Node 程式。允許嗎？' }]);
  message(b, 'user', '允許阿，其他限制照舊。');
  return b;
}
function progress(b, n) {
  for (let i = 0; i < n; i++) {
    message(b, 'assistant', [{ type: 'toolCall', id: `call${b.length}`, name: 'read', arguments: { path: 'fixture.txt' } }]);
    const call = b.at(-1).message.content[0].id;
    message(b, 'toolResult', [{ type: 'text', text: 'SYNTHETIC-LOG '.repeat(500) }], { toolCallId: call, toolName: 'read', isError: false });
    message(b, 'assistant', [{ type: 'thinking', thinking: 'HIDDEN-CANARY' }, { type: 'text', text: `Completed synthetic step ${i}. `.repeat(200) }]);
  }
}
test('flat compaction preserves exact owner inputs/assent scope while tool history does not enlarge the summary', () => {
  const b = fixture(); progress(b, 2); const first = prepareSourceCompaction('s', b);
  assert.equal(first.ready, true); const expectedSize = first.summaryBytes;
  for (let i = 0; i < 5; i++) {
    append(b, { type: 'compaction', firstKeptEntryId: b.at(-1).id, summary: first.summary, details: first.details });
    progress(b, 40);
    const next = prepareSourceCompaction('s', b);
    assert.equal(next.ready, true); assert.equal(next.summaryBytes, expectedSize);
    const packet = JSON.parse(next.summary);
    assert.deepEqual(packet.inputUpdates.map((v) => v.content), fixture().filter((e) => e.message.role === 'user').map((e) => e.message.content));
    assert.equal(packet.mode, 'bootstrap-awaiting-working-note');
    const linked = resolveSourcePointer('s', b, packet.inputUpdates[1].inReplyTo);
    assert.ok(readMemory(linked.index, { ref: linked.ref }).text.includes('不提權'));
    assert.ok(!next.summary.includes('SYNTHETIC-LOG')); assert.ok(!next.summary.includes('HIDDEN-CANARY'));
    assert.equal(next.previousSummaryReused, false);
  }
});
test('new literal corrections stay in order, not just the assistant interpretation', () => {
  const b = fixture(); progress(b, 1);
  message(b, 'user', '更正：先不要啟用自動壓縮。這不是加額度的授權。');
  const p = prepareSourceCompaction('s', b); const packet = JSON.parse(p.summary);
  assert.equal(packet.inputUpdates.length, 3);
  assert.equal(packet.inputUpdates.at(-1).content, b.at(-1).message.content);
  assert.match(packet.rules, /grant nothing independently/);
});
test('portable source pointers survive restart/fork but not scope removal or changed text', () => {
  const b = fixture(), p = JSON.parse(prepareSourceCompaction('s', b).summary);
  const pointer = p.inputUpdates[1].inReplyTo;
  for (const session of ['s', 'fork-with-inherited-entry']) {
    const resolved = resolveSourcePointer(session, structuredClone(b), pointer);
    assert.ok(readMemory(resolved.index, { ref: resolved.ref }).text.includes('不提權'));
  }
  assert.throws(() => resolveSourcePointer('s', b.slice(2), pointer), /reference-unavailable/);
  const changed = structuredClone(b); changed[1].message.content[0].text = 'Different source';
  assert.throws(() => resolveSourcePointer('s', changed, pointer), /source-changed-or-unavailable/);
  assert.throws(() => resolveSourcePointer('s', b, { ...pointer, entryId: '../private' }), /invalid-source-pointer/);
});
test('a complete branch can replace a large derived summary; imported or missing sources cannot', () => {
  const b = fixture(); progress(b, 1);
  append(b, { type: 'compaction', firstKeptEntryId: b[2].id, summary: 'OLD-DERIVED-NARRATIVE '.repeat(5000) });
  const p = prepareSourceCompaction('s', b);
  assert.equal(p.ready, true); assert.ok(p.summaryBytes < 10000); assert.ok(p.previousSummaryBytes > 80000);
  assert.ok(!p.summary.includes('OLD-DERIVED-NARRATIVE'));
  const missing = b.slice(1); assert.equal(prepareSourceCompaction('s', missing).reason, 'incomplete-source-branch');
  const imported = []; append(imported, { type: 'compaction', summary: 'Only surviving history', firstKeptEntryId: 'missing' });
  message(imported, 'user', 'Continue'); assert.equal(prepareSourceCompaction('s', imported).reason, 'imported-history-needs-original-sources');
});
test('unmapped materialized inputs, foreign context and unknown cut points decline instead of losing them', () => {
  for (const mutation of [
    (b) => append(b, { type: 'compaction', firstKeptEntryId: b[0].id, summary: 'prior', retainedTail: [{ role: 'user', content: 'Otherwise missing correction' }] }),
    (b) => append(b, { type: 'custom_message', customType: 'policy', content: 'Unknown policy' }),
    (b) => append(b, { type: 'compaction', firstKeptEntryId: 'missing', summary: 'prior' }),
  ]) {
    const b = fixture(); mutation(b); assert.equal(prepareSourceCompaction('s', b).ready, false);
  }
});
test('recognized rule outputs remain verbatim; irreducible inputs overflow without truncation', () => {
  const b = fixture();
  message(b, 'assistant', [{ type: 'toolCall', id: 'rule', name: 'read', arguments: { path: 'AGENTS.md' } }]);
  const rule = 'Do not delete protected policy or accounting.\n'.repeat(80);
  message(b, 'toolResult', [{ type: 'text', text: rule }], { toolCallId: 'rule', toolName: 'read', isError: false });
  const p = prepareSourceCompaction('s', b); assert.equal(JSON.parse(p.summary).ruleSources[0].content[0].text, rule);
  message(b, 'user', '不可遺失的要求'.repeat(5000));
  const declined = prepareSourceCompaction('s', b); assert.equal(declined.ready, false); assert.equal(declined.reason, 'required-source-spine-too-large');
  assert.equal(b.at(-1).message.content.length, '不可遺失的要求'.repeat(5000).length);
});
test('recognized withdrawal or credential-shaped inputs are not automatically republished', () => {
  for (const text of ['請忘記剛才貼的密碼。', 'Do not retain the earlier message.', `sk-${'x'.repeat(30)}`]) {
    const b = fixture(); message(b, 'user', text);
    assert.equal(prepareSourceCompaction('s', b).ready, false);
  }
});
test('large assent proposals stay retrievable without exhausting the packet or losing later revocations', () => {
  const b = [], originals = [], proposals = [];
  const user = (text) => { originals.push(text); message(b, 'user', text); };
  user('只做本機資料整理；不要寄送、不要加預算。');
  for (let i = 0; i < 20; i++) {
    const text = `提案 ${i}：${'說明😀，非新增權限。\n'.repeat(600)}最後條件：不寄送、不加預算。`;
    proposals.push(text); message(b, 'assistant', [{ type: 'text', text }]);
    user(i === 19 ? '可以先整理，但撤銷剛才任何寄送提議；費用仍未知，禁止填零。' : '同意，僅限剛才的範圍。');
  }
  const snapshot = structuredClone(b), result = prepareSourceCompaction('s', b);
  assert.equal(result.ready, true); assert.ok(result.summaryBytes < 16000);
  const packet = JSON.parse(result.summary);
  assert.deepEqual(packet.inputUpdates.map((x) => x.content), originals);
  assert.deepEqual(b, snapshot, 'no original entry is rewritten or deleted');
  assert.match(packet.rules, /unread or partial source is not permission/);
  const materializedBytes = proposals.reduce((n, x) => n + Buffer.byteLength(x), 0);
  assert.ok(materializedBytes > 32768, 'the assistant bodies alone exceeded the unchanged packet budget');
  for (let i = 1; i < packet.inputUpdates.length; i++) {
    const p = packet.inputUpdates[i].inReplyTo;
    const resolved = resolveSourcePointer('reopened-same-branch', structuredClone(b), p);
    let offset = 0, text = '', chunks = 0;
    do {
      const part = readMemory(resolved.index, { ref: resolved.ref, offset, limit: 1000 });
      assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 12000);
      text += part.text; offset = part.nextOffset; chunks++;
    } while (offset !== null);
    assert.ok(chunks > 1); assert.equal(text, proposals[i - 1]);
    assert.equal(sourceHash(text), p.sourceHash);
  }
});

test('an oversized unavailable antecedent is not replaced by an unresolvable pointer', () => {
  const b = fixture();
  message(b, 'assistant', [{ type: 'text', text: 'x'.repeat(LIMITS.sourceBytes + 1) }]);
  message(b, 'user', '同意');
  assert.equal(prepareSourceCompaction('s', b).reason, 'antecedent-source-unavailable');
});

test('source hashes cover exact visible text rather than assistant hidden reasoning', () => {
  const b = fixture(); b[1].message.content.unshift({ type: 'thinking', thinking: 'private' });
  const pointer = JSON.parse(prepareSourceCompaction('s', b).summary).inputUpdates[1].inReplyTo;
  assert.equal(pointer.sourceHash, sourceHash(b[1].message.content[1].text));
});
