import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceIndex, searchMemory, readMemory, memoryJson, LIMITS } from '../src/pi/pi-context.mjs';
const user = (id, text) => ({ type: 'message', id, message: { role: 'user', content: text } });
const tool = (id, text, name = 'read') => ({ type: 'message', id,
  message: { role: 'toolResult', toolCallId: id, toolName: name, isError: false, content: [{ type: 'text', text }] } });

test('earliest original instructions are found despite newer assistant/tool reports using the same words', () => {
  const original = '原則：第一性原則、可證偽性、最小充分原則。只整理草稿，不寄信；未知金額不代表零。';
  const b = [user('first', original), user('correction', '更正：先列未知事項，不替我做決定。')];
  for (let i = 0; i < 100; i++) {
    b.push(tool(`tool${i}`, `原則：工具報告 ${i}`));
    b.push({ type: 'message', id: `assistant${i}`, message: { role: 'assistant', content: [{ type: 'text', text: `原則：進度報告 ${i}` }] } });
  }
  const ix = sourceIndex('s', b);
  const found = searchMemory(ix, '原則', 5, { role: 'user', order: 'oldest' });
  assert.equal(found.matches.length, 1); assert.equal(found.matches[0].entryId, 'first');
  assert.equal(readMemory(ix, { ref: found.matches[0].ref }).text, original);
  assert.equal(found.authority, 'historical-recorded-role-not-identity-or-current-verification');
});
test('empty-query browse returns original user inputs in order, not materialized copies or derived summaries', () => {
  const b = [user('first', '原始限制'), user('second', '後來更正'),
    { type: 'compaction', id: 'c', summary: '原始限制的摘要', retainedTail: [{ role: 'user', content: '原始限制' }] }];
  const ix = sourceIndex('s', b);
  const oldest = searchMemory(ix, '', 10, { role: 'user', order: 'oldest' });
  assert.deepEqual(oldest.matches.map((m) => m.entryId), ['first', 'second']);
  assert.ok(oldest.matches.every((m) => m.origin === 'message'));
  assert.equal(oldest.method, 'original-user-browse');
  assert.equal(searchMemory(ix, '', 1, { role: 'user', order: 'newest' }).matches[0].entryId, 'second');
  assert.equal(searchMemory(ix, '', 1, { role: 'user' }).hasMore, true);
  const copied = searchMemory(ix, '原始限制', 10, { role: 'user' }).matches.find((m) => m.origin === 'retained-tail');
  assert.ok(copied); assert.equal(readMemory(ix, { ref: copied.ref }).origin, 'retained-tail');
  assert.equal(searchMemory(ix, '原始限制', 10, { role: 'compactionSummary' }).matches[0].origin, 'derived-summary');
});
test('memory receipts remain readable but do not recursively pollute search', () => {
  const ix = sourceIndex('s', [user('original', '原則 ORIGINAL'), tool('receipt', '原則 ECHO', 'mira_memory')]);
  assert.deepEqual(searchMemory(ix, '原則').matches.map((m) => m.entryId), ['original']);
  const receipt = [...ix.sources.values()].find((s) => s.entryId === 'receipt');
  assert.equal(readMemory(ix, { ref: receipt.ref }).text, '原則 ECHO');
});
test('search is bounded and explicit about a quota-limited index', () => {
  const ix = sourceIndex('s', Array.from({ length: LIMITS.sources + 2 }, (_, i) => user(`u${i}`, `request ${i}`)));
  const result = searchMemory(ix, '', 10, { role: 'user', order: 'oldest' });
  assert.equal(result.indexCoverage.limited, true); assert.equal(result.hasMore, true);
  assert.ok(!result.matches.some((m) => m.entryId === 'u0'), 'missing oldest source must not be presented as complete history');
  const large = sourceIndex('s', [user('oversize', 'x'.repeat(LIMITS.sourceBytes + 1)), user('ok', 'request')]);
  assert.equal(searchMemory(large, 'request').indexCoverage.limited, true);
  const dense = sourceIndex('s', Array.from({ length: 10 }, (_, i) => user(`u${i}`, '\u0080'.repeat(200))));
  const bounded = searchMemory(dense, '', 10, { role: 'user' });
  assert.ok(Buffer.byteLength(memoryJson(bounded)) <= LIMITS.outputBytes);
  if (bounded.matches.length < 10) assert.equal(bounded.hasMore, true);
});
test('selection adds no hidden/private sources or cross-session access and rejects ambiguous filters', () => {
  const b = [user('first', 'public words'), { type: 'message', id: 'a', message: { role: 'assistant',
    content: [{ type: 'thinking', thinking: 'HIDDEN' }, { type: 'text', text: 'visible' }] } },
    { type: 'custom', id: 'private', customType: 'another-extension', data: { value: 'PRIVATE' } }];
  const ix = sourceIndex('s', b);
  assert.deepEqual(searchMemory(ix, 'HIDDEN', 10, { role: 'assistant' }).matches, []);
  assert.deepEqual(searchMemory(ix, 'PRIVATE').matches, []);
  const ref = searchMemory(sourceIndex('other', b), 'public').matches[0].ref;
  assert.throws(() => readMemory(ix, { ref }), /reference-unavailable/);
  for (const options of [{ role: 'system' }, { order: 'random' }, { authorized: true }, null, []])
    assert.throws(() => searchMemory(ix, 'public', 5, options), /invalid-memory-query/);
  assert.throws(() => searchMemory(ix, ''), /invalid-memory-query/);
  assert.throws(() => searchMemory(ix, '', 5, { role: 'assistant' }), /invalid-memory-query/);
});
