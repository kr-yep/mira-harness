import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_BUILD, RUNTIME_KIND } from '../src/pi/pi-context-status.mjs';
import { sourceHash } from '../src/pi/pi-source-compaction.mjs';
import { registerContextExtension } from '../src/pi/pi-context-extension.mjs';
import { sourceIndex, projectContext, memoryJson, readMemory, searchMemory, LIMITS } from '../src/pi/pi-context.mjs';
function setup({ sourceCompaction = false } = {}) {
  const events = new Map(), commands = new Map(), tools = new Map(), branch = []; let active = ['mira_memory'];
  const pi = { on: (name, handler) => events.set(name, handler), registerCommand: (name, c) => commands.set(name, c),
    registerTool: (t) => tools.set(t.name, t), getActiveTools: () => active, getAllTools: () => [...tools.values()],
    appendEntry: (customType, data) => branch.push({ type: 'custom', id: `entry${branch.length}`, parentId: branch.at(-1)?.id ?? null, customType, data }) };
  const Type = new Proxy({}, { get: () => () => ({}) });
  const notifications = [], statuses = [];
  const ctx = { cwd: '/owned', ui: { notify(value) { notifications.push(value); }, setStatus(_key, value) { statuses.push(value); } }, sessionManager: { getCwd: () => '/owned', getBranch: () => branch, getSessionId: () => 'test-session' } };
  registerContextExtension(pi, { Type, StringEnum: () => ({}), scopeCwd: '/owned', sourceCompaction });
  return { pi, events, commands, tools, ctx, branch, notifications, statuses, setActive: (value) => { active = value; } };
}
test('extension respects scope, unavailable retrieval tool, audit/off and original system instructions', async () => {
  const f = setup(); const other = { ...f.ctx, cwd: '/other' };
  f.events.get('session_start')({}, other); assert.equal(f.tools.size, 0);
  assert.equal(f.events.get('context')({ messages: [] }, other), undefined);
  f.events.get('session_start')({}, f.ctx); assert.equal(f.tools.size, 1);
  const original = { systemPrompt: 'Do not remove original requirements.', systemPromptOptions: {} };
  assert.equal(f.events.get('before_agent_start')(original, f.ctx), undefined);
  assert.equal(original.systemPrompt, 'Do not remove original requirements.');
  f.setActive([]); assert.equal(f.events.get('context')({ messages: [] }, f.ctx), undefined);
  f.setActive(['mira_memory']);
  await f.commands.get('mira-context').handler('audit', f.ctx);
  assert.equal(f.events.get('context')({ messages: [] }, f.ctx), undefined);
  await f.commands.get('mira-context').handler('off', f.ctx);
  assert.equal(f.events.get('context')({ messages: [] }, f.ctx), undefined);
  // If off tried to build an index this deliberately unavailable session ID
  // would fall back with an error indicator. Off must not index at all.
  const originalId = f.ctx.sessionManager.getSessionId;
  f.ctx.sessionManager.getSessionId = () => { throw new Error('must-not-index'); };
  assert.equal(f.events.get('context')({ messages: [] }, f.ctx), undefined);
  assert.equal(f.statuses.at(-1), 'Mira context: off');
  f.ctx.sessionManager.getSessionId = originalId;
  await f.commands.get('mira-context').handler('on', f.ctx);
  assert.deepEqual(f.events.get('context')({ messages: [] }, f.ctx), { messages: [] });
  f.events.get('message_end')({ message: { role: 'assistant', usage: { input: 4, cacheRead: 1000, cacheWrite: 0, output: 2, totalTokens: 1006, cost: { total: NaN } } } }, f.ctx);
  await f.commands.get('mira-context').handler('status', f.ctx);
  const measured = JSON.parse(f.notifications.at(-1));
  assert.equal(measured.lastReportedUsage.input, 4); assert.equal(measured.lastReportedUsage.cacheRead, 1000);
  assert.equal(measured.lastReportedUsage.reportedCostUsd, null);
  assert.equal(measured.lastReportedUsage.mode, 'on');
  assert.ok(measured.systemPrompt.logicalToolSchemaBytes > 0);
  f.events.get('session_tree')({}, f.ctx);
  await f.commands.get('mira-context').handler('status', f.ctx);
  const status = JSON.parse(f.notifications.at(-1));
  assert.equal(status.projection, null); assert.equal(status.systemPrompt, null); assert.equal(status.lastReportedUsage, null);
  f.events.get('session_shutdown')({}, f.ctx);
  f.events.get('session_start')({ reason: 'resume' }, f.ctx);
  assert.equal(f.statuses.at(-1), 'Mira context: on');
  const tool = f.tools.get('mira_memory');
  await assert.rejects(tool.execute('x', { action: 'search', query: 'secret' }, undefined, undefined, other), /scope-unavailable/);
});
test('legacy-preview configuration preserves card revision guards without replacing compaction', async () => {
  const f = setup();
  f.branch.push({ type: 'message', id: 'owner', message: { role: 'user', content: '不要刪除原要求。' } });
  f.events.get('session_start')({}, f.ctx);
  const tool = f.tools.get('mira_memory');
  const run = async (params) => JSON.parse((await tool.execute('call', params, undefined, undefined, f.ctx)).content[0].text);
  const before = await run({ action: 'state' });
  assert.equal(before.status, 'missing');
  const ref = (await run({ action: 'search', query: '不要刪除' })).matches[0].ref;
  const card = JSON.stringify({ focus: { text: 'Preserve source', refs: [ref] }, pending: [{ text: 'Verify', refs: [ref] }], blockers: [], nextStep: 'Run tests.' });
  await run({ action: 'checkpoint', basis: before.basis, card });
  assert.equal((await run({ action: 'state' })).status, 'current');
  const original = [f.branch[0].message];
  const projected = f.events.get('context')({ messages: original }, f.ctx);
  assert.deepEqual(projected.messages[0], original[0]); assert.equal(projected.messages.length, 2);
  assert.equal(f.events.get('session_before_compact')({}, f.ctx), undefined);
  await f.commands.get('mira-context').handler('compact-preview', f.ctx);
  const status = JSON.parse(f.notifications.at(-1));
  assert.equal(status.compactionPreview.ready, true); assert.equal(status.compactionPreview.liveCompactionReplaced, false);
  assert.equal(status.compactionPreview.summary, undefined);
  f.branch.push({ type: 'message', id: 'correction', message: { role: 'user', content: '更正：先不要執行。' } });
  await assert.rejects(run({ action: 'checkpoint', basis: before.basis, card }), /stale-working-card/);
  assert.equal((await run({ action: 'state' })).status, 'stale');
  assert.equal(f.events.get('context')({ messages: original }, f.ctx).messages.length, 1);
});
test('enabled source compaction handles native hooks, portable recall, cancellation and explicit rollback modes', async () => {
  const f = setup({ sourceCompaction: true });
  const text = '保留原要求，不要增加額度。';
  f.branch.push({ type: 'message', id: 'owner', parentId: null, message: { role: 'user', content: text } });
  f.events.get('session_start')({}, f.ctx);
  const response = await f.tools.get('mira_memory').execute('read', { action: 'read', entryId: 'owner', sourceHash: sourceHash(text) }, undefined, undefined, f.ctx);
  assert.equal(JSON.parse(response.content[0].text).text, text);
  f.ctx.model = { contextWindow: 272000 };
  const event = { preparation: { firstKeptEntryId: 'owner', tokensBefore: 1000,
    settings: { keepRecentTokens: 20000, reserveTokens: 16384 } }, signal: { aborted: false } };
  const result = f.events.get('session_before_compact')(event, f.ctx);
  assert.equal(result.compaction.firstKeptEntryId, 'owner');
  assert.equal(JSON.parse(result.compaction.summary).inputUpdates[0].content, text);
  await f.commands.get('mira-context').handler('status', f.ctx);
  assert.equal(JSON.parse(f.notifications.at(-1)).compactionPreview.liveCompactionReplaced, false);
  f.events.get('session_compact')({ fromExtension: true, compactionEntry: { type: 'compaction', fromHook: true,
    summary: result.compaction.summary, details: result.compaction.details } }, f.ctx);
  await f.commands.get('mira-context').handler('status', f.ctx);
  assert.equal(JSON.parse(f.notifications.at(-1)).compactionPreview.liveCompactionReplaced, true);
  f.ctx.model.contextWindow = 8000;
  assert.deepEqual(f.events.get('session_before_compact')(event, f.ctx), { cancel: true });
  f.ctx.model.contextWindow = 272000;
  f.setActive([]); assert.deepEqual(f.events.get('session_before_compact')(event, f.ctx), { cancel: true });
  f.setActive(['mira_memory']);
  await f.commands.get('mira-context').handler('audit', f.ctx);
  assert.equal(f.events.get('session_before_compact')(event, f.ctx), undefined);
  await f.commands.get('mira-context').handler('off', f.ctx);
  assert.equal(f.events.get('session_before_compact')(event, f.ctx), undefined);
});
test('runtime status works without transcript indexing and load receipts do not accumulate on resume', async () => {
  const f = setup({ sourceCompaction: true });
  f.events.get('session_start')({ reason: 'reload' }, f.ctx);
  f.branch.push({ type: 'message', id: 'opaque', message: { role: 'user', get content() { throw new Error('must-not-index'); } } });
  f.events.get('session_start')({ reason: 'resume' }, f.ctx);
  assert.equal(f.branch.filter((e) => e.customType === RUNTIME_KIND).length, 1);
  await f.commands.get('mira-context').handler('off', f.ctx);
  const result = await f.tools.get('mira_memory').execute('status', { action: 'status' }, undefined, undefined, f.ctx);
  const status = JSON.parse(result.content[0].text);
  assert.equal(status.build, CONTEXT_BUILD); assert.equal(status.mode, 'off');
  assert.equal(status.observedBy, 'currently-running-extension-handler');
  assert.equal(status.saved.lastLoad.historicalOnly, true);
  assert.equal(status.saved.processLivenessProvenBySavedEntries, false);
  await assert.rejects(f.tools.get('mira_memory').execute('status', { action: 'status' }, undefined, undefined,
    { ...f.ctx, cwd: '/other' }), /scope-unavailable/);
});
test('recall uses safe JSON without changing original Unicode/control values', () => {
  const text = '\u202e\u009b🙂'.repeat(10000);
  const index = sourceIndex('s', [{ type: 'message', id: 'u', message: { role: 'user', content: text } }]);
  const ref = [...index.sources.keys()][0]; const result = readMemory(index, { ref, limit: 8000 });
  const rendered = memoryJson(result);
  assert.ok(!rendered.includes('\u202e')); assert.ok(!rendered.includes('\u009b'));
  assert.ok(Buffer.byteLength(rendered) <= 12000); assert.equal(JSON.parse(rendered).text, result.text);
});
test('an originally failed result is not archived when another hook changes its error flag', () => {
  const messages = [];
  for (let i = 0; i < 5; i++) messages.push(
    { role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: 'bash', arguments: {} }] },
    { role: 'toolResult', toolCallId: `c${i}`, toolName: 'bash', isError: i === 0, content: [{ type: 'text', text: 'output'.repeat(2000) }] });
  const index = sourceIndex('s', messages.map((message, i) => ({ type: 'message', id: String(i), message })));
  messages[1].isError = false;
  assert.deepEqual(projectContext(messages, index).messages[1], messages[1]);
});
test('a bounded index prioritizes recent sources and declines oversized sources without altering them', () => {
  const branch = Array.from({ length: LIMITS.sources + 5 }, (_, i) => ({ type: 'message', id: String(i), message: { role: 'user', content: `needle ${i}` } }));
  const index = sourceIndex('s', branch);
  assert.equal(index.sources.size, LIMITS.sources);
  assert.equal(searchMemory(index, 'needle').matches[0].excerpt, `needle ${LIMITS.sources + 4}`);
  const tooLarge = { type: 'message', id: 'large', message: { role: 'toolResult', content: 'x'.repeat(LIMITS.sourceBytes + 1) } };
  assert.equal(sourceIndex('s', [tooLarge]).sources.size, 0);
  assert.equal(tooLarge.message.content.length, LIMITS.sourceBytes + 1);
});
test('duplicate trailing tool results do not make an ambiguous group eligible for archival', () => {
  const messages = [];
  for (let i = 0; i < 5; i++) {
    const result = { role: 'toolResult', toolCallId: `c${i}`, toolName: 'read', isError: false, content: 'data'.repeat(2000) };
    messages.push({ role: 'assistant', content: [{ type: 'toolCall', id: `c${i}`, name: 'read', arguments: {} }] }, result);
    if (i === 0) messages.push(structuredClone(result));
  }
  const index = sourceIndex('s', messages.map((message, i) => ({ type: 'message', id: String(i), message })));
  const p = projectContext(messages, index);
  assert.equal(p.stats.archivedOutputs, 1);
  assert.deepEqual(p.messages[1], messages[1]); assert.deepEqual(p.messages[2], messages[2]);
});

test('model-accessible packing preview is read-only; checkpoint receipt distinguishes saving from compaction', async () => {
  const f = setup({ sourceCompaction: true });
  f.branch.push({ type: 'message', id: 'owner', parentId: null, message: { role: 'user', content: 'Audit only, no execution.' } });
  f.events.get('session_start')({}, f.ctx);
  const add = message => f.branch.push({ type: 'message', id: `m${f.branch.length}`, parentId: f.branch.at(-1).id, message });
  add({ role: 'assistant', content: [{ type: 'toolCall', id: 'read-rule', name: 'read', arguments: { path: 'SKILL.md' } }] });
  add({ role: 'toolResult', toolCallId: 'read-rule', toolName: 'read', isError: false, content: 'audit-data '.repeat(5000) });
  const run = async params => JSON.parse((await f.tools.get('mira_memory').execute('call', params, undefined, undefined, f.ctx)).content[0].text);
  const before = structuredClone(f.branch), preview = await run({ action: 'compact-preview' });
  assert.equal(preview.ready, false); assert.equal(preview.previewOnly, true);
  assert.equal(preview.liveCompactionReplaced, false); assert.equal(preview.extraInferenceCalls, 0);
  assert.equal(preview.summary, undefined); assert.ok(preview.breakdown.ruleSourceBytes > 40000);
  assert.deepEqual(f.branch, before);
  f.ctx.model = { contextWindow: 272000 };
  assert.deepEqual(f.events.get('session_before_compact')({ preparation: {} }, f.ctx), { cancel: true });
  assert.match(f.notifications.at(-1), /Required rules.*compact-preview.*another checkpoint cannot remove/);
  const state = await run({ action: 'state' });
  const receipt = await run({ action: 'checkpoint', basis: state.basis, card: JSON.stringify({
    focus: { text: 'Audit, not execute.', refs: [state.changes.userRefs[0]] }, pending: [], blockers: [], nextStep: 'Check remaining files.' }) });
  assert.equal(receipt.status, 'saved-not-compacted');
  assert.equal(receipt.invalidationAppliesTo, 'future-changes-not-this-save');
  assert.equal((await run({ action: 'state' })).status, 'current');
  const afterCheckpoint=await run({ action: 'compact-preview' });
  assert.equal(afterCheckpoint.ready, false);assert.equal(afterCheckpoint.nextAction,'reconcile-required-sources');
  assert.equal(f.branch.some(e => e.type === 'compaction'), false);
  const messages = f.branch.filter(e => e.type === 'message').map(e => e.message);
  const projected = f.events.get('context')({ messages }, f.ctx);
  assert.match(JSON.stringify(projected),/audit-data audit-data/,'a saved note must not hide required rule output');
  await f.commands.get('mira-context').handler('audit', f.ctx);
  assert.equal(f.events.get('context')({ messages }, f.ctx), undefined);
  await f.commands.get('mira-context').handler('off', f.ctx);
  assert.equal(f.events.get('context')({ messages }, f.ctx), undefined);
  assert.deepEqual(messages, before.filter(e => e.type === 'message').map(e => e.message));
});
