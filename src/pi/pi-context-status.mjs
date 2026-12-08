import { SOURCE_COMPACTION, sourceHash } from './pi-source-compaction.mjs';

export const CONTEXT_BUILD = 'notes-scoped-recall/8';
export const RUNTIME_KIND = 'mira-context-runtime/v1';

// Observations only: a saved load receipt is NOT proof a process is still alive,
// and a source summary/hash is NOT proof of semantic completeness.
export function savedContextEvidence(sessionId, branch) {
  const load = branch.findLast((e) => e.type === 'custom' && e.customType === RUNTIME_KIND
    && e.data?.sessionId === sessionId && typeof e.data?.build === 'string'
    && /^[a-z0-9/-]{1,80}$/.test(e.data.build) && typeof e.data.sourceCompaction === 'boolean');
  const at = branch.findLastIndex((e) => e.type === 'compaction');
  const c = branch[at];
  const source = c?.fromHook === true && [SOURCE_COMPACTION, 'mira-source-spine/v1', 'mira-source-spine/v2'].includes(c.details?.kind)
    && typeof c.summary === 'string' && c.details.summaryHash === sourceHash(c.summary);
  const reply = at < 0 ? undefined : branch.slice(at + 1).find((e) => {
    const m = e.message, u = m?.usage;
    return e.type === 'message' && m?.role === 'assistant' && !['error', 'aborted'].includes(m.stopReason)
      && u && [u.input, u.cacheRead, u.cacheWrite].every((v) => Number.isSafeInteger(v) && v >= 0)
      && u.input + u.cacheRead + u.cacheWrite > 0;
  });
  const u = reply?.message.usage;
  return {
    lastLoad: load ? { entryId: load.id, build: load.data.build, sourceCompaction: load.data.sourceCompaction,
      historicalOnly: true } : null,
    lastCompaction: !c ? null : { entryId: c.id,
      engine: source ? c.details.kind : c.fromHook ? 'other-or-unverified-hook' : 'native-or-unmarked',
      summaryBytes: typeof c.summary === 'string' ? Buffer.byteLength(c.summary) : null,
      usageRecorded: c.usage != null,
      postCompactionReplyRecorded: !!reply,
      firstPostCompactionPromptTokens: u ? u.input + u.cacheRead + u.cacheWrite : null },
    semanticCompletenessProven: false,
    processLivenessProvenBySavedEntries: false,
  };
}
