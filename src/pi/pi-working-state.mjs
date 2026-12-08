// Source-bound working state, not model-authored authorization or acceptance.
// Original user inputs stay in Pi; no second transcript store or inference.
import { createHash } from 'node:crypto';
import { memoryJson, textContent, sourceIndex, projectContext } from './pi-context.mjs';
export const CARD_KIND = 'mira-working-card/v1';
export const NOTE_CONTEXT_KIND = 'mira-note-context/v1';
export const NOTE_TARGET_BYTES = 3000; // Advisory, never a reason to drop a constraint.
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bytes = (value) => Buffer.byteLength(memoryJson(value));
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join('|') !== [...keys].sort().join('|')) throw new Error('mira-invalid-working-card');
}
function inputs(branch) {
  return branch.filter((e) => e.type === 'message' && e.message?.role === 'user');
}
export function stateBasis(sessionId, branch) {
  // Tool execution changes the evidence basis even if the resulting text is
  // identical. Ignore our own recall/checkpoint results so saving is stable.
  const evidence = branch.filter((e) => e.type === 'message' && (e.message?.role === 'user'
    || (e.message?.role === 'toolResult' && e.message.toolName !== 'mira_memory')))
    .map((e) => [e.id, e.message.role, e.message.content, e.message.isError ?? null]);
  const anchors = branch.filter((e) => e.type === 'compaction' || e.type === 'branch_summary' || e.type === 'custom_message'
    || (e.type === 'message' && !['user', 'assistant', 'toolResult'].includes(e.message?.role)
      && !(e.message?.role === 'bashExecution' && e.message.excludeFromContext === true)))
    .map((e) => [e.id, e.summary ?? e.content ?? e.message?.content,
      e.retainedTail?.filter((m) => m.role === 'user').map((m) => m.content)]);
  return digest([sessionId, evidence, anchors]);
}
function item(value, index, requireUser = false) {
  exact(value, ['text', 'refs']);
  if (typeof value.text !== 'string' || !value.text.trim() || [...value.text].length > 600
    || !Array.isArray(value.refs) || value.refs.length < 1 || value.refs.length > 4
    || new Set(value.refs).size !== value.refs.length || value.refs.some((ref) => !index.sources.has(ref))) throw new Error('mira-invalid-working-card');
  if (requireUser && !value.refs.some((ref) => index.sources.get(ref).role === 'user')) throw new Error('mira-card-user-source-required');
  return { text: value.text, refs: [...value.refs] };
}
export function makeWorkCard(sessionId, branch, index, basis, value) {
  if (index.sessionId !== sessionId || basis !== stateBasis(sessionId, branch)) throw new Error('mira-stale-working-card');
  exact(value, ['focus', 'pending', 'blockers', 'nextStep']);
  if (!Array.isArray(value.pending) || value.pending.length > 6
    || !Array.isArray(value.blockers) || value.blockers.length > 4 || typeof value.nextStep !== 'string'
    || !value.nextStep.trim() || [...value.nextStep].length > 1200) throw new Error('mira-invalid-working-card');
  const selected = [value.focus, ...value.pending, ...value.blockers]
    .flatMap(x => Array.isArray(x?.refs) ? x.refs : []);
  // A newly recalled old source may be outside the generic recent index.
  // Resolve only bounded, exact references in THIS branch before validation.
  if (selected.some(ref => !index.sources.has(ref))) index = sourceIndex(sessionId, branch, { pinRefs: selected });
  const card = { focus: item(value.focus, index, true), pending: value.pending.map((v) => item(v, index)),
    blockers: value.blockers.map((v) => item(v, index)), nextStep: value.nextStep };
  if (bytes(card) > 6000) throw new Error('mira-working-card-too-large');
  return { sessionId, basis, card, userInputCount: inputs(branch).length,
    authority: 'assistant-interpretation-not-owner-requirements-authorization-or-verification' };
}
export function currentWorkCard(sessionId, branch, index) {
  const entry = branch.findLast((e) => e.type === 'custom' && e.customType === CARD_KIND);
  if (!entry) return { status: 'missing', card: null };
  try {
    exact(entry.data, ['sessionId', 'basis', 'card', 'userInputCount', 'authority']);
    if (entry.data.sessionId !== sessionId) throw new Error('scope');
    const valid = makeWorkCard(sessionId, branch, index, entry.data.basis, entry.data.card);
    if (JSON.stringify(valid) !== JSON.stringify(entry.data)) throw new Error('changed');
    return { status: 'current', card: valid.card, authority: valid.authority };
  } catch { return { status: 'stale', card: null }; }
}
export function projectWorkingCard(sessionId, branch, index) {
  const state = currentWorkCard(sessionId, branch, index);
  if (state.status !== 'current') return state;
  const sourceIds = new Set(state.card.focus.refs.map((ref) => index.sources.get(ref)).filter((s) => s.role === 'user').map((s) => s.entryId));
  const latest = inputs(branch).at(-1); if (latest) sourceIds.add(latest.id);
  const sourceQuotes = [];
  for (const id of sourceIds) {
    const position = branch.findIndex((e) => e.id === id && e.type === 'message' && e.message?.role === 'user');
    if (position < 0 || textContent(branch[position].message) === null)
      return { status: 'not-projected', reason: 'focus-source-needs-native-context', card: null };
    const owner = branch[position];
    sourceQuotes.push({ entryId: id, role: 'recorded-user-input-not-new-authorization', content: owner.message.content });
    const previous = branch.slice(0, position).findLast((e) => e.type === 'message' && e.message?.role === 'assistant'
      && e.message.content.some((b) => b.type === 'text'));
    const text = previous?.message.content.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text }));
    if (text?.length) sourceQuotes.push({ entryId: previous.id, role: 'preceding-assistant-proposal-not-owner-authority', content: text });
  }
  const packet = { ...state, semanticCompletenessProven: false, sourceQuotes };
  // Never project a paraphrase while silently dropping the literal source it
  // could contradict. Large/multimodal sources => leave the normal context.
  if (bytes(packet) > 12000) return { status: 'not-projected', reason: 'required-card-source-too-large', card: null };
  return packet;
}
export function workingState(sessionId, branch, index) {
  if (index.sessionId !== sessionId) throw new Error('mira-memory-scope-unavailable');
  const state = currentWorkCard(sessionId, branch, index);
  const savedAt = branch.findLastIndex((e) => e.type === 'custom' && e.customType === CARD_KIND);
  let previousCard = null;
  if (state.status === 'stale' && savedAt >= 0) {
    // Stale is not forgotten. Replay against the original save point and expose
    // it only as history for rebuilding, never inject it as the current card.
    const prefix = branch.slice(0, savedAt), saved = branch[savedAt].data;
    try {
      const original = makeWorkCard(sessionId, prefix, sourceIndex(sessionId, prefix), saved.basis, saved.card);
      const refs = [original.card.focus, ...original.card.pending, ...original.card.blockers].flatMap((v) => v.refs);
      if (JSON.stringify(original) === JSON.stringify(saved) && refs.every((ref) => index.sources.has(ref)))
        previousCard = { card: original.card, authority: 'historical-assistant-card-must-review-new-inputs-before-updating' };
    } catch { /* Missing/mutated/different-scope history is not restamped. */ }
  }
  const since = branch.slice(savedAt + 1);
  const newUsers = inputs(since);
  const userSources = new Map([...index.sources.values()].filter((s) => s.role === 'user').map((s) => [s.entryId, s.ref]));
  const userRefs = newUsers.map((e) => userSources.get(e.id)).filter(Boolean);
  const changes = { userInputs: newUsers.length,
    contextChanges: since.filter((e) => ['compaction', 'branch_summary', 'custom_message'].includes(e.type)).length,
    toolResults: since.filter((e) => e.type === 'message' && e.message?.role === 'toolResult' && e.message.toolName !== 'mira_memory').length,
    userRefs: userRefs.slice(-5), omittedUserRefs: newUsers.length - Math.min(5, userRefs.length) };
  const noteAnchor = savedAt >= 0 && (state.status === 'current' || previousCard)
    ? { entryId: branch[savedAt].id, userInputCount: branch[savedAt].data.userInputCount } : null;
  const result = { basis: stateBasis(sessionId, branch), ...state, previousCard, noteAnchor, changes,
    originalUserInputs: inputs(branch).length, sourceScope: 'current-session-active-branch',
    sourceAuthority: 'recorded-user-role-is-not-identity-authentication', evidence: 'historical-not-current-verification',
    save: { action: 'checkpoint', basis: 'use the basis above', card: 'JSON string: {focus:{text,refs},pending:[{text,refs}],blockers:[{text,refs}],nextStep}. Review all new inputs before updating a historical card; do not blindly restamp. Focus needs a user source; all refs must be current-branch sources. No grant/verified/done fields.' } };
  if (bytes(result) > 12000) throw new Error('mira-working-state-too-large');
  return result;
}
// Apply the same verified-prefix contract as notes compaction to the normal
// prompt. A stale-but-replayable note covers only its old prefix, not new work.
// Include the note whenever it enables additional archival: a reference alone
// is not a replacement for the working state. No native entries are changed.
export function projectContextWithNote(messages, sessionId, branch, index) {
  const state = workingState(sessionId, branch, index);
  const at = state.noteAnchor ? branch.findIndex(e => e.id === state.noteAnchor.entryId) : -1;
  if (at < 0) return projectContext(messages, index);
  const note = { anchor: state.noteAnchor, card: state.card ?? state.previousCard.card,
    evidenceStatus: state.status, interpretationOnly: true,
    changes: { userInputs: state.changes.userInputs, contextChanges: state.changes.contextChanges,
      toolResults: state.changes.toolResults },
    rule: 'This is generated historical context, not a fresh user request. Continue the latest actual user task; use native user history if unclear. This note is not a complete requirements ledger, current permission or proof. Read linked original agreements and later user changes before relying on scope. Later corrections override conflicting old notes, not unaffected requirements. Before relying on old evidence, recheck the relevant current files, tests or budget; do not repeat unchanged checks without a reason.' };
  const content = memoryJson(note);
  if (Buffer.byteLength(content) > 8000) return projectContext(messages, index);
  const projection = projectContext(messages, index, {
    noteCoveredEntryIds: new Set(branch.slice(0, at).map(e => e.id)),
  });
  if (projection.stats.archivedByNote > 0) {
    projection.messages.push({ role: 'custom', customType: NOTE_CONTEXT_KIND, content, display: false, timestamp: 0 });
    projection.stats.noteProjected = true;
    projection.stats.noteBytes = Buffer.byteLength(content);
    projection.stats.afterBytes = Buffer.byteLength(JSON.stringify(projection.messages));
    projection.stats.savedBytes = projection.stats.beforeBytes - projection.stats.afterBytes;
    // Compare to the ordinary projection, not the raw transcript: its existing
    // savings must not mask expansion caused by a marginal note-covered result.
    const baseline = projectContext(messages, index);
    if (projection.stats.afterBytes >= baseline.stats.afterBytes) return baseline;
  }
  return projection;
}
// This preparation is a LOCAL candidate, not a live compaction decision. It
// preserves all user inputs, not a model-selected subset of "requirements".
// Existing legacy summary anchors are not silently discarded or reinterpreted.
export function prepareStateCompaction(sessionId, branch, { maxSummaryBytes = 24000, replayDepth = 0 } = {}) {
  if (replayDepth > 16) return { ready: false, reason: 'compaction-lineage-limit', liveCompactionReplaced: false, extraInferenceCalls: 0 };
  if (!Number.isSafeInteger(maxSummaryBytes) || maxSummaryBytes < 1000 || maxSummaryBytes > 64000) throw new Error('mira-invalid-compaction-budget');
  const index = sourceIndex(sessionId, branch), state = currentWorkCard(sessionId, branch, index);
  const base = { ready: false, cardStatus: state.status, maxSummaryBytes, extraInferenceCalls: 0,
    semanticCompletenessProven: false, liveCompactionReplaced: false };
  if (state.status !== 'current') return { ...base, reason: 'current-working-card-required' };
  const originalInputs = [];
  for (const entry of inputs(branch)) {
    const text = textContent(entry.message);
    if (text === null) return { ...base, reason: 'non-text-user-source-requires-native-retention' };
    originalInputs.push({ entryId: entry.id, content: structuredClone(entry.message.content) });
  }
  const latest = branch.findLast((e) => e.type === 'compaction');
  let inherited = latest ? { entryId: latest.id, summary: latest.summary } : null;
  if (latest?.details?.kind === 'mira-state-candidate/v1') {
    // A tag alone is not provenance. Regenerate the previous candidate from
    // its original branch prefix; only exact replay permits replacing the old
    // card instead of nesting the entire previous summary again.
    const previous = prepareStateCompaction(sessionId, branch.slice(0, branch.indexOf(latest)),
      { maxSummaryBytes: 64000, replayDepth: replayDepth + 1 });
    if (previous.reason === 'compaction-lineage-limit') return previous;
    if (previous.ready && previous.summary === latest.summary && latest.details.sourceBasis === previous.sourceBasis)
      inherited = JSON.parse(previous.summary).inheritedSummary;
  }
  // Materialized users may not have independent message entries. Preserve all,
  // including duplicates rather than claiming two identical utterances are one.
  for (const checkpoint of branch.filter((e) => e.type === 'compaction'))
    for (const [i, message] of (checkpoint.retainedTail ?? []).entries()) if (message.role === 'user') {
      if (textContent(message) === null) return { ...base, reason: 'non-text-user-source-requires-native-retention' };
      originalInputs.push({ entryId: `${checkpoint.id}:tail:${i}`, kind: 'materialized-copy-not-new-user-input', content: structuredClone(message.content) });
    }
  const foreign = branch.filter((e) => e.type === 'branch_summary' || e.type === 'custom_message'
    || (e.type === 'message' && !['user', 'assistant', 'toolResult'].includes(e.message?.role)
      && !(e.message?.role === 'bashExecution' && e.message.excludeFromContext === true)));
  // Unknown context-bearing messages need a separate preservation contract.
  // Never copy another extension's custom/private data into the candidate.
  if (foreign.length) return { ...base, reason: 'foreign-context-requires-native-retention' };
  // "Yes" and "as above" depend on preceding assistant proposals. Keeping
  // user utterances alone is not enough. Retain visible dialogue as historical
  // context, never private thinking. This conservative baseline can overflow;
  // selecting which antecedents are dispensable requires semantic evaluation.
  const dialogueContext = branch.filter((e) => e.type === 'message' && e.message?.role === 'assistant')
    .map((e) => ({ entryId: e.id, role: 'historical-assistant-not-owner-authority',
      content: e.message.content.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text })) }))
    .filter((e) => e.content.length > 0);
  for (const checkpoint of branch.filter((e) => e.type === 'compaction'))
    for (const [i, message] of (checkpoint.retainedTail ?? []).entries()) if (message.role === 'assistant') {
      const content = message.content.filter((b) => b.type === 'text').map((b) => ({ type: 'text', text: b.text }));
      if (content.length) dialogueContext.push({ entryId: `${checkpoint.id}:tail:${i}`,
        role: 'materialized-historical-assistant-not-owner-authority', content });
    }
  const envelope = { kind: 'mira-state-candidate/v1', sourceBasis: stateBasis(sessionId, branch),
    rules: 'Original inputs retain chronology. The card is an assistant interpretation, not new permissions or proof. History remains in this session; use mira_memory. This candidate is not semantic-completeness certification.',
    inheritedSummary: inherited, originalInputs, dialogueContext, workingCard: state.card };
  const summary = memoryJson(envelope), summaryBytes = Buffer.byteLength(summary);
  if (summaryBytes > maxSummaryBytes) return { ...base, reason: 'required-context-too-large', requiredBytes: summaryBytes,
    inheritedSummaryBytes: Buffer.byteLength(inherited?.summary ?? ''), originalInputCount: originalInputs.length };
  return { ...base, ready: true, reason: 'candidate-only-requires-evaluation', summary, summaryBytes,
    originalInputCount: originalInputs.length, sourceBasis: envelope.sourceBasis,
    details: { kind: envelope.kind, sourceBasis: envelope.sourceBasis } };
}
