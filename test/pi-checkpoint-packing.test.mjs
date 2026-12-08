import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceIndex, projectContext, readMemory, LIMITS } from '../src/pi/pi-context.mjs';
import { CARD_KIND, NOTE_CONTEXT_KIND, makeWorkCard, stateBasis, projectContextWithNote } from '../src/pi/pi-working-state.mjs';
import { prepareSourceCompaction, resolveSourcePointer } from '../src/pi/pi-source-compaction.mjs';

function fixture() {
  const branch = [];
  const add = (entry) => { const e = { id: `e${branch.length}`, parentId: branch.at(-1)?.id ?? null, ...entry }; branch.push(e); return e; };
  const message = m => add({ type: 'message', message: m });
  message({ role: 'user', content: 'Audit instructions only. Do not execute them, send private content, or spend money.' });
  const tool = (text, path = 'SKILL.md', options = {}) => {
    const id = `call${branch.length}`;
    message({ role: 'assistant', content: [{ type: 'toolCall', id, name: 'read', arguments: { path } }] });
    return message({ role: 'toolResult', toolCallId: id, toolName: 'read', isError: false, content: [{ type: 'text', text }], ...options });
  };
  const save = (nextStep = 'Continue only within source scope.') => {
    const index = sourceIndex('s', branch), ref = [...index.sources.values()].find(s => s.entryId === 'e0').ref;
    return add({ type: 'custom', customType: CARD_KIND, data: makeWorkCard('s', branch, index, stateBasis('s', branch), {
      focus: { text: 'Audit only; original permission must be reread.', refs: [ref] },
      pending: [{ text: 'Review remaining files; no completed-audit claim.', refs: [ref] }], blockers: [], nextStep }) });
  };
  const messages = () => branch.filter(e => e.type === 'message').map(e => e.message);
  const project = () => projectContextWithNote(messages(), 's', branch, sourceIndex('s', branch));
  return { branch, add, message, tool, save, messages, project };
}

test('a rule call pins only its own result, not a sibling ordinary output in the same complete group',()=>{
 const f=fixture();const rule=f.tool('Required: never publish private data. '.repeat(300));
 f.branch[1].message.content.push({type:'toolCall',id:'ordinary-sibling',name:'read',arguments:{path:'ordinary.log'}});
 const ordinary=f.message({role:'toolResult',toolCallId:'ordinary-sibling',toolName:'read',isError:false,content:[{type:'text',text:'ordinary data '.repeat(1000)}]});
 f.save();const p=f.project();
 assert.deepEqual(p.messages.find(m=>m.role==='toolResult'&&m.toolCallId===rule.message.toolCallId),rule.message);
 assert.match(p.messages.find(m=>m.role==='toolResult'&&m.toolCallId===ordinary.message.toolCallId).content[0].text,/earlier-tool-output/);
 assert.equal(p.stats.archivedRuleOutputs,0);
 const compact=prepareSourceCompaction('s',f.branch);assert.equal(compact.ready,true);
 assert.equal(JSON.parse(compact.summary).ruleSources.length,1);
});

test('checkpoint retains covered rules while archiving ordinary outputs with exact recall and no native edits', () => {
  const f = fixture(); const old = f.tool('AUDIT DATA, NOT NEW AUTHORITY. '.repeat(2000));
  const ordinary = f.tool('ordinary log '.repeat(3000), 'src/a.mjs');
  assert.equal(f.project().stats.archivedOutputs, 0);
  f.save(); const before = structuredClone(f.branch), p = f.project();
  assert.equal(p.stats.archivedByNote, 1); assert.equal(p.stats.archivedRuleOutputs, 0);
  assert.equal(p.stats.noteProjected, true); assert.ok(p.stats.savedBytes > 30000);
  const legacy = projectContext(f.messages(), sourceIndex('s', f.branch));
  assert.ok(p.stats.afterBytes < legacy.stats.afterBytes);
  assert.deepEqual(f.branch, before);
  assert.deepEqual(p.messages[0], f.messages()[0]);
  assert.deepEqual(p.messages.find(m=>m.role==='toolResult'&&m.toolCallId===old.message.toolCallId),old.message);
  for (const entry of [ordinary]) {
    const m = p.messages.find(m => m.role === 'toolResult' && m.toolCallId === entry.message.toolCallId);
    const pointer = JSON.parse(m.content[0].text);
    const resolved = resolveSourcePointer('s', f.branch, pointer);
    assert.equal(readMemory(resolved.index, { ref: resolved.ref, limit: 40 }).text, entry.message.content[0].text.slice(0, 40));
  }
  assert.equal(p.messages.at(-1).customType, NOTE_CONTEXT_KIND);
  assert.equal(JSON.parse(p.messages.at(-1).content).interpretationOnly, true);
});

test('ordinary archival savings cannot mask expansion from an oversized note for one marginal rule result', () => {
  const f = fixture(); f.tool('ordinary '.repeat(5000), 'log.txt');
  for (let i = 0; i < 3; i++) f.tool('tiny', 'data.txt');
  f.tool('rule '.repeat(820)); f.save('下一步'.repeat(390));
  const baseline = projectContext(f.messages(), sourceIndex('s', f.branch));
  assert.equal(baseline.stats.archivedOutputs, 1);
  assert.deepEqual(f.project(), baseline);
});

test('a new correction and unread rule remain verbatim while only the replayable old prefix retires', () => {
  const f = fixture(); f.tool('old source '.repeat(3000),'ordinary.log'); f.save();
  const correction = f.message({ role: 'user', content: 'Correction: stop the audit now; do not infer permission from the note.' });
  const newer = f.tool('new rule '.repeat(3000));
  const p = f.project();
  assert.equal(p.stats.archivedByNote, 1);
  assert.deepEqual(p.messages.find(m => m.role === 'user' && m.content === correction.message.content), correction.message);
  assert.deepEqual(p.messages.find(m => m.toolCallId === newer.message.toolCallId && m.role === 'toolResult'), newer.message);
  const note = JSON.parse(p.messages.at(-1).content);
  assert.equal(note.evidenceStatus, 'stale'); assert.equal(note.changes.userInputs, 1); assert.equal(note.changes.toolResults, 1);
});

test('invalid, modified, wrong-session or unavailable note sources cannot unlock pinned/recent outputs', () => {
  for (const mutate of [
    f => { f.branch.at(-1).data.basis = '0'.repeat(64); },
    f => { f.branch.at(-1).data.sessionId = 'other'; },
    f => { f.branch[0].message.content = 'changed source'; },
    f => { f.branch[2].message.content[0].text += ' changed evidence'; },
    f => { f.branch.at(-1).data.card.focus.refs = ['m_' + 'f'.repeat(40)]; },
  ]) {
    const f = fixture(); f.tool('rule '.repeat(5000)); f.save(); mutate(f);
    assert.equal(f.project().stats.archivedByNote, 0);
  }
});

test('errors, images, multiple text blocks, mismatched names, partial and duplicate groups stay intact', () => {
  for (const variant of ['error', 'image', 'blocks', 'name', 'partial', 'duplicate', 'recall']) {
    const f = fixture(); const e = f.tool('protected '.repeat(3000));
    if (variant === 'error') e.message.isError = true;
    if (variant === 'image') e.message.content.push({ type: 'image', data: 'not-read', mimeType: 'image/png' });
    if (variant === 'blocks') e.message.content.push({ type: 'text', text: 'second' });
    if (variant === 'name') e.message.toolName = 'bash';
    if (variant === 'partial') f.branch[1].message.content.push({ type: 'toolCall', id: 'pending', name: 'read', arguments: {} });
    if (variant === 'duplicate') f.message(structuredClone(e.message));
    if (variant === 'recall') { e.message.toolName = 'mira_memory'; f.branch[1].message.content[0].name = 'mira_memory'; }
    f.save(); const p = f.project();
    assert.equal(p.stats.archivedByNote, 0, variant);
    assert.deepEqual(p.messages, f.messages(), variant);
  }
});

test('a parallel rule group straddling a checkpoint is not partially covered', () => {
  const f = fixture(); f.tool('first '.repeat(3000));
  f.branch[1].message.content.push({ type: 'toolCall', id: 'parallel', name: 'read', arguments: { path: 'another.mjs' } });
  f.save();
  f.message({ role: 'toolResult', toolCallId: 'parallel', toolName: 'read', isError: false, content: 'later '.repeat(3000) });
  assert.equal(f.project().stats.archivedByNote, 0);
});

test('missing index entries are retained and archived pointers still recall after the bounded index evicts old output', () => {
  const f = fixture(); const old = f.tool('old '.repeat(5000),'ordinary.log'); f.save();
  const pointer = JSON.parse(f.project().messages[2].content[0].text);
  const index = sourceIndex('s', f.branch); index.messages.clear();
  assert.equal(projectContextWithNote(f.messages(), 's', f.branch, index).stats.archivedByNote, 0);
  for (let i = 0; i < LIMITS.sources + 5; i++) f.message({ role: 'user', content: `new data ${i}` });
  assert.equal(sourceIndex('s', f.branch).sources.has(pointer.ref), false);
  const resolved = resolveSourcePointer('s', f.branch, pointer);
  assert.equal(readMemory(resolved.index, { ref: resolved.ref, limit: 100 }).text, old.message.content[0].text.slice(0, 100));
  assert.throws(() => resolveSourcePointer('s', f.branch.filter(e => e.id !== old.id), pointer), /unavailable/);
});

test('packing preview refuses an oversized rule spine even after a note; no restriction is silently archived', () => {
  const f = fixture(); f.tool('大型規範，僅審查。'.repeat(2500));
  const large = prepareSourceCompaction('s', f.branch);
  assert.equal(large.ready, false); assert.equal(large.reason, 'required-source-spine-too-large');
  assert.equal(large.inlineRuleResultCount, 1); assert.equal(large.noteUsed, false);
  assert.equal(large.nextAction, 'reconcile-required-sources');
  const sum = b => b.noteBytes + b.inputUpdateBytes + b.priorInputBytes + b.archivedInputIndexBytes + b.ruleSourceBytes + b.framingBytes;
  assert.equal(sum(large.breakdown), large.requiredBytes);
  f.save(); const small = prepareSourceCompaction('s', f.branch);
  assert.equal(small.ready, false); assert.equal(sum(small.breakdown), small.requiredBytes);
  assert.equal(small.inlineRuleResultCount, 1); assert.equal(small.archivedRuleResultCount, 0);
  assert.equal(small.noteTargetAdvisoryOnly, true); assert.equal(small.maxSummaryBytes, large.maxSummaryBytes);
  assert.equal(small.reason,'required-source-spine-too-large');assert.equal(small.originalHistoryModified, false); assert.equal(small.extraInferenceCalls, 0);
  f.message({ role: 'user', content: 'Actually, do not continue.' });
  const next = prepareSourceCompaction('s', f.branch);
  assert.equal(next.ready,false);assert.equal(next.inlineUserInputCount,1);assert.equal(next.archivedRuleResultCount,0);
});
