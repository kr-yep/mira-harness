// Bounded chronological access to native records, not another transcript store.
// No inference, filesystem scan, hidden thinking, cross-session or sibling reads.
import { createHash } from 'node:crypto';
import { LIMITS, memoryJson, searchMemory, sourceIndex, textContent } from './pi-context.mjs';
export const sourceHash = text => createHash('sha256').update(text).digest('hex');
const roles = ['user', 'assistant', 'toolResult'];
const visible = e => e.message?.role === 'assistant'
  ? e.message.content?.filter(b => b.type === 'text').map(b => b.text).join('\n') : textContent(e.message);
function position(branch, id) {
  if (!/^[\w-]{1,64}$/.test(id ?? '')) throw new Error('mira-invalid-history-cursor');
  const at = branch.findIndex(e => e.id === id);
  if (at < 0) throw new Error('mira-memory-reference-unavailable');
  return at;
}
function eligible(e, role) {
  return e.type === 'message' && e.message?.role === role
    && !(role === 'toolResult' && e.message.toolName === 'mira_memory')
    && !(role === 'assistant' && !visible(e));
}
function sourceFor(sessionId, e) {
  return [...sourceIndex(sessionId, [e]).sources.values()].find(s => s.entryId === e.id && s.role === e.message.role);
}
export function searchHistory(sessionId, branch, query, limit = 5, options = {}) {
  // Validate through the shared literal-search contract, then select a bounded
  // page BEFORE indexing. Old matches cannot be crowded out by recent logs.
  searchMemory(sourceIndex(sessionId, []), query, limit, options);
  const { role, order = 'newest', offset = 0 } = options;
  const needle = query.trim() ? query.toLowerCase() : '';
  const matching = branch.filter(e => {
    if (e.type === 'compaction') return role === 'compactionSummary' && typeof e.summary === 'string' && e.summary.toLowerCase().includes(needle);
    if (e.type !== 'message' || !roles.includes(e.message?.role) || (role && e.message.role !== role)
        || (e.message.role === 'toolResult' && e.message.toolName === 'mira_memory')) return false;
    const text = visible(e); return typeof text === 'string' && !!text && text.toLowerCase().includes(needle);
  });
  if (order === 'newest') matching.reverse();
  const page = matching.slice(offset, offset + limit).map(e => e.type === 'compaction' ? { ...e, retainedTail: [] } : e);
  // sourceIndex is reverse-chronological by input order; restore native order
  // for its ordinal map before asking for the caller's requested order.
  const nativePage = order === 'newest' ? [...page].reverse() : page;
  const index = sourceIndex(sessionId, nativePage);
  const result = searchMemory(index, query, limit, { role, order });
  if (result.hasMore && limit > 1) return searchHistory(sessionId, branch, query, limit - 1, options);
  result.offset = offset; result.hasMore = offset + page.length < matching.length;
  result.nextOffset = result.hasMore ? offset + page.length : null;
  result.offsetUnits = 'matching-native-records';
  result.unavailableEntryIds = page.filter(e => ![...index.sources.values()].some(s => s.entryId === e.id)).map(e => e.id);
  result.indexCoverage = { textOnly: true, limited: index.limited, nativeHistorySearched: true, retainedCopiesExcluded: true };
  if (Buffer.byteLength(memoryJson(result)) > LIMITS.outputBytes) {
    if (limit > 1) return searchHistory(sessionId, branch, query, limit - 1, options);
    throw new Error('mira-memory-output-limit');
  }
  return result;
}

export function historyManifest(branch) {
  const users = branch.filter(e => eligible(e, 'user'));
  return { scope: 'current-session-active-branch-native-records', userInputCount: users.length,
    firstUserEntryId: users[0]?.id ?? null, latestUserEntryId: users.at(-1)?.id ?? null,
    browse: { action: 'history', role: 'user' },
    warning: 'Notes are interpretations, not permissions or verification. Search/read original records when needed; review later user changes before relying on an older agreement.' };
}
export function laterUserHistory(branch, entryId) {
  const at = position(branch, entryId.split(':tail:')[0]);
  const users = branch.slice(at + 1).filter(e => eligible(e, 'user'));
  return { laterUserInputs: users.length, latestUserEntryId: users.at(-1)?.id ?? null,
    review: { action: 'history', role: 'user', afterEntryId: branch[at].id },
    authority: 'read-source-and-later-changes-not-a-current-grant' };
}
export function historyPage(sessionId, branch, { role = 'user', afterEntryId, throughEntryId, limit = 5 } = {}) {
  if (!roles.includes(role) || !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('mira-invalid-history-query');
  const after = afterEntryId === undefined ? -1 : position(branch, afterEntryId);
  const last = branch.findLastIndex(e => eligible(e, role));
  const through = throughEntryId === undefined ? last : position(branch, throughEntryId);
  if (through >= 0 && !eligible(branch[through], role)) throw new Error('mira-invalid-history-cursor');
  const candidates = [], antecedents = new Map(); let preceding = null;
  for (let i = 0; i <= through; i++) {
    const e = branch[i];
    if (e.type === 'message' && e.message?.role === 'assistant' && visible(e)) preceding = e;
    if (i > after && eligible(e, role)) { candidates.push(e); if (role === 'user') antecedents.set(e.id, preceding); }
  }
  const snapshot = through >= 0 ? branch[through].id : null, entries = [];
  const envelope = count => ({ kind: 'native-history-page', scope: 'current-session-active-branch-only', role, entries,
    throughEntryId: snapshot, hasMore: count < candidates.length,
    newerMatchingRecordsExist: last > through,
    next: count < candidates.length ? { action: 'history', role, afterEntryId: entries.at(-1).entryId, throughEntryId: snapshot, limit } : null,
    authority: 'historical-recorded-role-not-identity-authorization-or-current-verification' });
  for (const e of candidates.slice(0, limit)) {
    const source = sourceFor(sessionId, e);
    const row = { entryId: e.id, role, ...(source ? { sourceHash: sourceHash(source.text) }
      : { sourceUnavailable: true, reason: 'nontext-or-source-limit-use-original-tree' }) };
    if (role === 'user') {
      const previous = antecedents.get(e.id), p = previous && sourceFor(sessionId, previous);
      row.inReplyTo = p ? { entryId: previous.id, sourceHash: sourceHash(p.text) } : null;
      if (previous && !p) row.antecedentUnavailable = true;
    }
    if (role === 'toolResult' && /^[\w-]{1,80}$/.test(e.message.toolName ?? '')) row.toolName = e.message.toolName;
    // Preserve literal user block structure. Never include assistant thinking.
    if (source) row.content = role === 'assistant' ? source.text : structuredClone(e.message.content);
    entries.push(row);
    if (Buffer.byteLength(memoryJson(envelope(entries.length))) > LIMITS.outputBytes) {
      delete row.content;
      if (source) { row.readRequired = true; row.sourceBytes = Buffer.byteLength(source.text); }
      if (Buffer.byteLength(memoryJson(envelope(entries.length))) > LIMITS.outputBytes) { entries.pop(); break; }
    }
  }
  if (candidates.length && !entries.length) throw new Error('mira-history-envelope-too-large');
  return envelope(entries.length);
}
