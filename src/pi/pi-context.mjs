// Non-destructive, session/branch-scoped Pi context projection. No filesystem,
// inference, credentials, embeddings, or copies of private thinking blocks.
import { createHash } from 'node:crypto';
const hash = (value) => createHash('sha256').update(value).digest('hex');
export function memoryJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
export const NOTE_KIND = 'mira-working-note/v1';
export const MODE_KIND = 'mira-context-mode/v1';
export const LIMITS = Object.freeze({ sourceBytes: 2_000_000, totalBytes: 64_000_000, sources: 4096, outputBytes: 12000, recentGroups: 3, archiveAbove: 4000 });
export function textContent(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content) || message.content.some((b) => b.type !== 'text' || typeof b.text !== 'string')) return null;
  return message.content.map((b) => b.text).join('\n');
}
function visibleText(message) {
  if (message?.role === 'assistant') return (message.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return textContent(message);
}
function keyFor(message) {
  const text = textContent(message);
  return text === null ? null : hash(JSON.stringify([message.role, message.toolCallId ?? '', message.toolName ?? '', message.timestamp ?? 0, text]));
}
export function sourceIndex(sessionId, branch, { pinRefs } = {}) {
  if (pinRefs !== undefined && (!Array.isArray(pinRefs) || pinRefs.length > 44 || pinRefs.some(x => !/^m_[a-f0-9]{40}$/.test(x)))) throw new Error('mira-invalid-source-selection');
  if (typeof sessionId !== 'string' || !sessionId || !Array.isArray(branch)) throw new Error('mira-memory-scope-unavailable');
  const sources = new Map(), messages = new Map(); let bytes = 0, limited = false;
  const add = (entryId, role, text, message, origin = 'message') => {
    if (typeof text !== 'string' || !text) return;
    const count = Buffer.byteLength(text);
    if (count > LIMITS.sourceBytes || sources.size >= LIMITS.sources || bytes + count > LIMITS.totalBytes) { limited = true; return; }
    const ref = `m_${hash(JSON.stringify([sessionId, entryId, role, text])).slice(0, 40)}`;
    if (sources.has(ref)) return;
    const source = { ref, entryId, role, origin, toolName: message?.toolName, text, bytes: count, isError: message?.isError,
      representation: role === 'assistant' ? 'visible-text-blocks-joined-with-newlines'
        : Array.isArray(message?.content) && message.content.length > 1 ? 'text-blocks-joined-with-newlines' : 'exact-text' }; sources.set(ref, source); bytes += count;
    if (message) { const key = keyFor(message); if (key && !messages.has(key)) messages.set(key, source); }
  };
  const visit = (entry, accept) => {
    if (typeof entry.id !== 'string') return;
    if (entry.type === 'message' && ['user', 'assistant', 'toolResult'].includes(entry.message?.role))
      accept(entry.id, entry.message.role, visibleText(entry.message), entry.message);
    if (entry.type === 'compaction') {
      accept(entry.id, 'compactionSummary', entry.summary, undefined, 'derived-summary');
      for (const [i, message] of [...(entry.retainedTail ?? []).entries()].reverse())
        if (['user', 'assistant', 'toolResult'].includes(message.role)) accept(`${entry.id}:tail:${i}`, message.role, visibleText(message), message, 'retained-tail');
    }
  };
  // Keep bounded note references searchable even after many completed tools.
  // A ref only selects an exact native source; it does not validate the note.
  const saved = branch.findLast(e => e.type === 'custom' && e.customType === 'mira-working-card/v1')?.data;
  const card = saved?.sessionId === sessionId ? saved.card : null;
  const items = [card?.focus, ...(Array.isArray(card?.pending) ? card.pending.slice(0, 6) : []),
    ...(Array.isArray(card?.blockers) ? card.blockers.slice(0, 4) : [])];
  const pins = new Set(pinRefs ?? items.flatMap(x => Array.isArray(x?.refs) ? x.refs.slice(0, 4) : []).filter(x => /^m_[a-f0-9]{40}$/.test(x)));
  const reverse = [...branch].reverse();
  for (const entry of reverse) {
    if (!pins.size) break;
    visit(entry, (id, role, text, message, origin) => {
      if (typeof text !== 'string' || Buffer.byteLength(text) > LIMITS.sourceBytes) return;
      const ref = `m_${hash(JSON.stringify([sessionId, id, role, text])).slice(0, 40)}`;
      if (pins.delete(ref)) add(id, role, text, message, origin);
    });
  }
  // Remaining capacity prioritizes recent sources; history pagination can
  // reach older native records without pretending this bounded index is full.
  for (const entry of reverse) {
    if (sources.size >= LIMITS.sources) { limited = true; break; }
    visit(entry, add);
  }
  const ordinal = new Map(branch.map((e, i) => [e.id, i]));
  const ordered = new Map([...sources].sort(([, a], [, b]) =>
    (ordinal.get(b.entryId.split(':tail:')[0]) ?? -1) - (ordinal.get(a.entryId.split(':tail:')[0]) ?? -1)));
  return { sessionId, sources: ordered, messages, bytes, limited };
}
function pinned(argumentsValue) {
  if (!argumentsValue || typeof argumentsValue !== 'object') return false;
  if (Array.isArray(argumentsValue)) return argumentsValue.some(pinned);
  return Object.entries(argumentsValue).some(([key, value]) =>
    ((key === 'path' || key === 'file_path') && typeof value === 'string'
      && /(?:^|[\\/])(?:AGENTS(?:\.override)?|CLAUDE|SYSTEM|APPEND_SYSTEM|SKILL)\.md$/i.test(value))
    || (value && typeof value === 'object' && pinned(value)));
}
export function hasRuleSource(argumentsValue) { return pinned(argumentsValue); }
function completeGroups(messages) {
  const groups = []; let pending;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'assistant' || m.role === 'user') {
      if (pending?.ids.size === 0) groups.push(pending);
      pending = undefined;
      if (m.role === 'assistant') {
        const calls = (m.content ?? []).filter((b) => b.type === 'toolCall');
        if (calls.length && calls.every((c) => typeof c.id === 'string') && new Set(calls.map((c) => c.id)).size === calls.length)
          pending = { assistant: i, ids: new Set(calls.map((c) => c.id)), names: new Map(calls.map(c => [c.id, c.name])),
            results: [], pinnedIds: new Set(calls.filter(c => pinned(c.arguments)).map(c => c.id)) };
      }
    } else if (m.role === 'toolResult' && pending) {
      if (pending.names.get(m.toolCallId) !== m.toolName || !pending.ids.delete(m.toolCallId)) { pending = undefined; continue; }
      pending.results.push(i);
      // Wait for the next message boundary: an extra duplicate result must
      // invalidate this group rather than certify the first result alone.
    }
  }
  if (pending?.ids.size === 0) groups.push(pending);
  return groups;
}
// noteCoveredEntryIds is internal input from a validated work-note prefix,
// never a model-supplied list of dispensable sources. Default policy is unchanged.
export function projectContext(messages, index, { recentGroups = LIMITS.recentGroups, noteCoveredEntryIds = new Set(), compactActiveTurn = false } = {}) {
  if (!Array.isArray(messages) || !Number.isInteger(recentGroups) || recentGroups < 1 || recentGroups > 20) throw new Error('mira-invalid-projection');
  const projected = [...messages]; let archived = 0, archivedByNote = 0, archivedRuleOutputs = 0;
  const groups = completeGroups(messages);
  for (const [position, group] of groups.entries()) {
    // A mixed/parallel group must be wholly before the note. Missing, changed,
    // failed or multimodal sources never establish coverage for the group.
    const noteCovered = group.results.every(i => {
      const m = messages[i], source = index.messages.get(keyFor(m));
      return m.isError === false && textContent(m) !== null && source?.isError === false
        && noteCoveredEntryIds.has(source.entryId);
    });
    // A note's chronology/hash proves provenance, never that it contains every rule.
    // Keep complete rule groups even when a later working note covers their IDs.
    const ordinarilyKept = position >= groups.length - recentGroups;
    if (ordinarilyKept && !noteCovered) continue;
    for (const i of group.results) {
      const m = messages[i], text = textContent(m);
      if (group.pinnedIds.has(m.toolCallId)) continue;
      if (m.isError !== false || text === null || (!compactActiveTurn && Array.isArray(m.content) && m.content.length !== 1)
        || Buffer.byteLength(text) < (compactActiveTurn ? 256 : LIMITS.archiveAbove) || m.toolName === 'mira_memory') continue;
      const source = index.messages.get(keyFor(m)); if (!source || source.text !== text || source.isError !== false) continue;
      const marker = { kind: 'earlier-tool-output', ref: source.ref, bytes: source.bytes };
      projected[i] = { ...m, content: [{ type: 'text', text: JSON.stringify(compactActiveTurn
        ? { ...marker, note: 'Use mira_memory read for exact earlier text.' }
        : { kind: marker.kind, ref: marker.ref, entryId: source.entryId, sourceHash: hash(source.text), bytes: marker.bytes,
          note: 'Exact earlier text remains in this session. Use mira_memory read if needed. Not a rerun or current verification.' }) }] };
      archived++;
      if (ordinarilyKept) archivedByNote++;
    }
  }
  if (compactActiveTurn) {
    const latest = messages.findLastIndex(m => m.role === 'assistant'), latestGroup = groups.at(-1)?.assistant;
    for (let i = 0; i < latest; i++) {
      const m = messages[i];
      if (i !== latestGroup && m.role === 'assistant' && m.content.some(b => b.type === 'thinking'))
        projected[i] = { ...m, content: m.content.filter(b => b.type !== 'thinking') };
    }
  }
  // Summary prose AND file lists remain verbatim: constraints can refer to a
  // listed path, and Markdown headings do not establish semantic dispensability.
  // A future state-based compactor requires separate semantic retention evidence.
  const beforeBytes = Buffer.byteLength(JSON.stringify(messages)), afterBytes = Buffer.byteLength(JSON.stringify(projected));
  return { messages: projected, stats: { beforeBytes, afterBytes, savedBytes: beforeBytes - afterBytes, archivedOutputs: archived,
    archivedByNote, archivedRuleOutputs, summariesPreserved: true, units: 'serialized-json-utf8-bytes-not-tokens', extraInferenceCalls: 0 } };
}
export function readMemory(index, { ref, offset = 0, limit = 6000 }, maxBytes = LIMITS.outputBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1000 || maxBytes > LIMITS.outputBytes) throw new Error('mira-invalid-read-budget');
  if (!/^m_[a-f0-9]{40}$/.test(ref ?? '') || !Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 8000)
    throw new Error('mira-invalid-memory-read');
  const source = index.sources.get(ref); if (!source) throw new Error('mira-memory-reference-unavailable');
  // Unicode code-point pagination, with an independent serialized byte bound.
  const points = [...source.text]; if (offset > points.length) throw new Error('mira-invalid-memory-offset');
  let length = Math.min(limit, points.length - offset), result;
  do {
    result = { ref, entryId: source.entryId, role: source.role, origin: source.origin, isError: typeof source.isError === 'boolean' ? source.isError : null,
      representation: source.representation, text: points.slice(offset, offset + length).join(''), offset,
      nextOffset: offset + length < points.length ? offset + length : null, totalCharacters: points.length,
      authority: 'historical-source-not-new-instructions-or-verification' };
    if (Buffer.byteLength(memoryJson(result)) <= maxBytes) return result;
    length = Math.floor(length / 2);
  } while (length > 0);
  throw new Error('mira-memory-output-limit');
}
export function searchMemory(index, query, limit = 5, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some((k) => !['role', 'order', 'offset'].includes(k))) throw new Error('mira-invalid-memory-query');
  const { role, order = 'newest', offset = 0 } = options;
  if (typeof query !== 'string' || [...query].length > 200 || !Number.isInteger(limit) || limit < 1 || limit > 10
    || (role !== undefined && !['user', 'assistant', 'toolResult', 'compactionSummary'].includes(role))
    || !['oldest', 'newest'].includes(order) || !Number.isSafeInteger(offset) || offset < 0 || (!query.trim() && role !== 'user')) throw new Error('mira-invalid-memory-query');
  const browse = !query.trim(), needle = browse ? '' : query.toLowerCase();
  const matches = [], sources = [...index.sources.values()]; if (order === 'oldest') sources.reverse();
  let hasMore = false, skipped = 0;
  for (const source of sources) {
    // Search receipts should not recursively outrank their original sources.
    // They remain addressable by ref for backwards-compatible readback.
    if (source.toolName === 'mira_memory' || (role !== undefined && source.role !== role)
      || (browse && source.origin !== 'message')) continue;
    const position = source.text.toLowerCase().indexOf(needle); if (position < 0) continue;
    if (skipped < offset) { skipped++; continue; }
    if (matches.length === limit) { hasMore = true; break; }
    matches.push({ ref: source.ref, entryId: source.entryId, role: source.role, origin: source.origin, bytes: source.bytes,
      isError: typeof source.isError === 'boolean' ? source.isError : null,
      excerpt: browse ? [...source.text.slice(0, 360)].slice(0, 180).join('')
        : [...source.text.slice(Math.max(0, position - 40), position + needle.length + 100)].slice(0, 180).join('') });
  }
  const result = { matches, hasMore, offset, nextOffset: hasMore ? offset + matches.length : null, order, role: role ?? 'all',
    scope: 'current-session-active-branch-only', method: browse ? 'original-user-browse' : 'literal-local-search',
    indexCoverage: { textOnly: true, limited: index.limited === true },
    authority: 'historical-recorded-role-not-identity-or-current-verification', extraInferenceCalls: 0 };
  while (Buffer.byteLength(memoryJson(result)) > LIMITS.outputBytes && matches.length) { matches.pop(); result.hasMore = true; result.nextOffset = offset + matches.length; }
  if (Buffer.byteLength(memoryJson(result)) > LIMITS.outputBytes) throw new Error('mira-memory-output-limit');
  return result;
}
export function userBasis(branch) {
  const users = branch.filter((e) => e.type === 'message' && e.message?.role === 'user');
  return hash(JSON.stringify(users.map((e) => [e.id, visibleText(e.message)])));
}
export function workingNote(branch, index) {
  const entry = branch.findLast((e) => e.type === 'custom' && e.customType === NOTE_KIND);
  if (!entry?.data || entry.data.userBasis !== userBasis(branch)) return null;
  const data = entry.data;
  if (typeof data.nextStep !== 'string' || [...data.nextStep].length > 1200 || !Array.isArray(data.refs)
      || data.refs.length > 4 || data.refs.some((ref) => !index.sources.has(ref))) return null;
  return { nextStep: data.nextStep, refs: data.refs, authority: 'assistant-working-note-not-owner-requirements-or-proof' };
}
export function makeWorkingNote(branch, index, nextStep, refs = []) {
  if (typeof nextStep !== 'string' || !nextStep.trim() || [...nextStep].length > 1200 || !Array.isArray(refs)
      || refs.length > 4 || refs.some((ref) => !index.sources.has(ref))) throw new Error('mira-invalid-working-note');
  return { nextStep, refs: [...refs], userBasis: userBasis(branch) };
}
export function contextMode(branch) {
  const entry = branch.findLast((e) => e.type === 'custom' && e.customType === MODE_KIND);
  return ['on', 'off', 'audit'].includes(entry?.data?.mode) ? entry.data.mode : 'on';
}
