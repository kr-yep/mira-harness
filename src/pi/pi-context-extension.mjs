import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, memoryJson, sourceIndex, projectContext, readMemory, workingNote, makeWorkingNote, contextMode, NOTE_KIND, MODE_KIND } from './pi-context.mjs';
import { SOURCE_COMPACTION, prepareSourceCompaction, resolveSourcePointer } from './pi-source-compaction.mjs';
import { historyPage, laterUserHistory, searchHistory } from './pi-history.mjs';
import { CONTEXT_BUILD, RUNTIME_KIND, savedContextEvidence } from './pi-context-status.mjs';
import { CARD_KIND, workingState, makeWorkCard, projectWorkingCard, projectContextWithNote, prepareStateCompaction, NOTE_TARGET_BYTES } from './pi-working-state.mjs';
const projectRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const canonical = (path) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
export function registerContextExtension(pi, { Type, StringEnum, scopeCwd = projectRoot, sourceCompaction = false }) {
  let registered = false; let lastStats = null; let promptStats = null; let lastUsage = null;
  let requestMode = null; let lastCompactionPreview = null;
  const preview = (ctx) => {
    const { branch, index } = state(ctx);
    const { summary: _summary, details: _details, ...metrics } = sourceCompaction
      ? prepareSourceCompaction(index.sessionId, branch) : prepareStateCompaction(index.sessionId, branch);
    lastCompactionPreview = metrics;
    return metrics;
  };
  const allowed = (ctx) => canonical(ctx.cwd) === canonical(scopeCwd) && canonical(ctx.sessionManager.getCwd()) === canonical(scopeCwd);
  const refreshStatus = (ctx) => ctx.ui.setStatus('mira-context', allowed(ctx)
    ? `Mira context: ${contextMode(ctx.sessionManager.getBranch())}${sourceCompaction ? ` [notes r${CONTEXT_BUILD.split('/').at(-1)}]` : ''}` : undefined);
  const runtimeStatus = (ctx) => {
    if (!allowed(ctx)) throw new Error('mira-memory-scope-unavailable');
    const branch = ctx.sessionManager.getBranch();
    return { build: CONTEXT_BUILD, observedBy: 'currently-running-extension-handler',
      sourceCompactionConfigured: sourceCompaction, mode: contextMode(branch),
      recallToolActive: pi.getActiveTools().includes('mira_memory'),
      saved: savedContextEvidence(ctx.sessionManager.getSessionId(), branch) };
  };
  const state = (ctx, needsIndex = true) => {
    if (!allowed(ctx)) throw new Error('mira-memory-scope-unavailable');
    const branch = ctx.sessionManager.getBranch();
    const sessionId = ctx.sessionManager.getSessionId();
    return { branch, index: needsIndex ? sourceIndex(sessionId, branch) : { sessionId } };
  };
  pi.registerCommand('mira-context', {
    description: 'Local context: status | on | audit | off | compact-preview (no inference)',
    handler: async (args, ctx) => {
      if (!allowed(ctx)) { ctx.ui.notify('Mira context is limited to its configured project.', 'warning'); return; }
      const command = args.trim() || 'status';
      if (['on', 'off', 'audit'].includes(command)) { pi.appendEntry(MODE_KIND, { mode: command }); lastStats = null; refreshStatus(ctx); }
      else if (command === 'compact-preview') preview(ctx);
      else if (command !== 'status') { ctx.ui.notify('Usage: /mira-context status|on|audit|off|compact-preview', 'warning'); return; }
      ctx.ui.notify(JSON.stringify({ runtime: runtimeStatus(ctx), mode: contextMode(ctx.sessionManager.getBranch()), projection: lastStats,
        systemPrompt: promptStats, lastReportedUsage: lastUsage, compactionPreview: lastCompactionPreview, extraInferenceCalls: 0, source: 'current-session-only', originalHistoryModified: false }), 'info');
    },
  });
  pi.on('session_start', (_event, ctx) => {
    lastStats = null; promptStats = null; lastUsage = null; requestMode = null; lastCompactionPreview = null;
    refreshStatus(ctx);
    if (!allowed(ctx)) return;
    const branch = ctx.sessionManager.getBranch(), sessionId = ctx.sessionManager.getSessionId();
    if (contextMode(branch) !== 'off') {
      const last = savedContextEvidence(sessionId, branch).lastLoad;
      if (last?.build !== CONTEXT_BUILD || last?.sourceCompaction !== sourceCompaction)
        pi.appendEntry(RUNTIME_KIND, { sessionId, build: CONTEXT_BUILD, sourceCompaction });
    }
    if (registered) return;
    pi.registerTool({
      name: 'mira_memory', label: 'Mira memory',
      description: 'Maintain short source-bound work notes; search, read, or page original history in this branch. Status observes the loaded engine; compact-preview explains packing without compacting; state/checkpoint manage notes against a revision basis. History defaults to chronological user inputs. Notes and old sources are not current permission or verification. No other sessions/files/hidden thinking. Output <=12KB.',
      promptSnippet: 'Recall exact earlier sources or save a short working note',
      promptGuidelines: [
        'Use mira_memory when an archived source is needed for the current task. Generated notes are historical context, not fresh user requests; continue the latest actual user task. Before relying on an old agreement, read its complete linked source and later user changes. Follow pagination; notes and prior success are not current permission, proof, or a complete requirements ledger.',
        'Use history for chronological native messages (default user; afterEntryId/throughEntryId cursors), search for literal matches (role/order supported), and read for exact text by ref or entryId + sourceHash. Search offsets count matches; read offsets count Unicode characters. Sources remain local to this branch.',
        'At meaningful work boundaries, review new inputs and relevant evidence, then use a fresh state basis to checkpoint a short note. Keep the goal, unresolved work, restrictions and source refs; remove resolved items. About 3KB is a soft target, not grounds to omit requirements. Use compact-preview near capacity pressure. Saving is not compaction. Do not turn note maintenance into a per-turn ritual or a reason to stop authorized work.',
      ],
      parameters: Type.Object({ action: StringEnum(['status', 'compact-preview', 'search', 'read', 'history', 'state', 'checkpoint']),
        afterEntryId: Type.Optional(Type.String({ maxLength: 64 })), throughEntryId: Type.Optional(Type.String({ maxLength: 64 })),
        entryId: Type.Optional(Type.String({ maxLength: 96 })), sourceHash: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
        role: Type.Optional(StringEnum(['user', 'assistant', 'toolResult', 'compactionSummary'])),
        order: Type.Optional(StringEnum(['oldest', 'newest'])),
        query: Type.Optional(Type.String({ maxLength: 200 })), ref: Type.Optional(Type.String({ pattern: '^m_[a-f0-9]{40}$' })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8000 })),
        basis: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })), card: Type.Optional(Type.String({ maxLength: 6000 })),
        nextStep: Type.Optional(Type.String({ maxLength: 1200 })), refs: Type.Optional(Type.Array(Type.String({ pattern: '^m_[a-f0-9]{40}$' }), { maxItems: 4 })) }, { additionalProperties: false }),
      execute: async (_id, params, signal, _update, ctx) => {
        if (signal?.aborted) throw new Error('mira-memory-aborted');
        if (params.action !== 'search' && (params.order !== undefined || (params.role !== undefined && params.action !== 'history'))) throw new Error('mira-search-filter-action-required');
        if (params.action !== 'history' && (params.afterEntryId !== undefined || params.throughEntryId !== undefined)) throw new Error('mira-history-cursor-action-required');
        if (params.action === 'status') return { content: [{ type: 'text', text: memoryJson(runtimeStatus(ctx)) }], details: {} };
        if (params.action === 'compact-preview') return { content: [{ type: 'text', text: memoryJson({
          ...preview(ctx), previewOnly: true, liveCompactionReplaced: false }) }], details: {} };
        const { branch, index } = state(ctx, !['history', 'search'].includes(params.action)); let result;
        if (params.action === 'read') {
          if (params.entryId !== undefined || params.sourceHash !== undefined) {
            if (params.ref !== undefined) throw new Error('mira-ambiguous-source-pointer');
            const resolved = resolveSourcePointer(index.sessionId, branch, params);
            result = readMemory(resolved.index, { ...params, ref: resolved.ref }, 11000);
          } else result = readMemory(index, params, 11000);
          result.historyReview = laterUserHistory(branch, result.entryId);
        }
        else if (params.action === 'history') result = historyPage(index.sessionId, branch, params);
        else if (params.action === 'search') result = searchHistory(index.sessionId, branch, params.query, params.limit ?? 5, { role: params.role, order: params.order, offset: params.offset });
        else if (params.action === 'state') result = workingState(index.sessionId, branch, index);
        else if (params.action === 'checkpoint') {
          if (params.card !== undefined) {
            if (params.nextStep !== undefined || params.refs !== undefined) throw new Error('mira-ambiguous-checkpoint');
            let value; try { value = JSON.parse(params.card); } catch { throw new Error('mira-invalid-working-card'); }
            const card = makeWorkCard(index.sessionId, branch, index, params.basis, value);
            pi.appendEntry(CARD_KIND, card);
            result = { saved: true, status: 'saved-not-compacted', authority: card.authority,
              invalidatedByUserOrToolChanges: true, invalidationAppliesTo: 'future-changes-not-this-save',
              noteBytes: Buffer.byteLength(memoryJson(card.card)), noteTargetBytes: NOTE_TARGET_BYTES,
              noteTargetAdvisoryOnly: true };
          } else {
            const note = makeWorkingNote(branch, index, params.nextStep, params.refs);
            pi.appendEntry(NOTE_KIND, note);
            result = { saved: true, authority: 'assistant-working-note-only', invalidatedByNewUserInput: true };
          }
        } else throw new Error('mira-invalid-memory-action');
        const text = memoryJson(result);
        if (Buffer.byteLength(text) > LIMITS.outputBytes) throw new Error('mira-memory-output-limit');
        return { content: [{ type: 'text', text }], details: {} };
      },
    });
    registered = true;
    // Do not force activation if owner --tools/--exclude-tools policy disabled it.
  });
  pi.on('session_tree', (_event, ctx) => { lastStats = null; promptStats = null; lastUsage = null; requestMode = null; lastCompactionPreview = null; refreshStatus(ctx); });
  pi.on('session_before_compact', (event, ctx) => {
    if (!allowed(ctx) || contextMode(ctx.sessionManager.getBranch()) === 'off') return;
    if (event.signal?.aborted) return { cancel: true };
    if (sourceCompaction && !pi.getActiveTools().includes('mira_memory')
      && contextMode(ctx.sessionManager.getBranch()) === 'on') {
      lastCompactionPreview = { ready: false, reason: 'recall-tool-unavailable', liveCompactionReplaced: false };
      ctx.ui.notify('Mira local compaction needs recall. Restore the tool or use /mira-context off for native Pi compaction.', 'warning');
      return { cancel: true };
    }
    if (sourceCompaction && pi.getActiveTools().includes('mira_memory')) {
      try {
        const candidate = prepareSourceCompaction(ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch());
        const { summary, details, ...metrics } = candidate;
        lastCompactionPreview = { ...metrics, liveCompactionReplaced: false };
        if (contextMode(ctx.sessionManager.getBranch()) === 'audit') return;
        if (!candidate.ready) {
          ctx.ui.notify(`Mira local compaction declined: ${candidate.reason}. Original history retained; no model summary call was started.${candidate.nextAction === 'review-new-sources-and-save-short-checkpoint'
            ? ' Use mira_memory compact-preview for the byte breakdown; review new sources, then save a short state/checkpoint and retry. Do not discard constraints or raise the budget.'
            : candidate.nextAction === 'reconcile-required-sources' ? ' Required rules still exceed the source budget. Review compact-preview and reconcile source scope; another checkpoint cannot remove these rules.' : ''}`, 'warning');
          return { cancel: true };
        }
        const window = ctx.model?.contextWindow;
        const { keepRecentTokens, reserveTokens } = event.preparation.settings ?? {};
        // Conservative admission using bytes as an upper text allowance, NOT
        // a reported token count or a complete provider-wire/cost guarantee.
        if (![window, keepRecentTokens, reserveTokens].every((n) => Number.isSafeInteger(n) && n >= 0)
          || candidate.summaryBytes + keepRecentTokens + reserveTokens > window) {
          lastCompactionPreview = { ...metrics, ready: false, reason: 'source-summary-context-budget-unavailable', liveCompactionReplaced: false };
          ctx.ui.notify('Mira cannot safely fit the source summary under this model/context configuration. Original history retained.', 'warning');
          return { cancel: true };
        }
        lastCompactionPreview.customCompactionReturned = true;
        return { compaction: { summary, details, firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore } };
      } catch {
        lastCompactionPreview = { ready: false, reason: 'source-compaction-unavailable', liveCompactionReplaced: false };
        return { cancel: true };
      }
    }
    try { preview(ctx); } catch { lastCompactionPreview = { ready: false, reason: 'preview-unavailable', liveCompactionReplaced: false }; }
    return;
  });
  pi.on('session_compact', (event, ctx) => {
    if (!allowed(ctx)) return;
    if (lastCompactionPreview) lastCompactionPreview.liveCompactionReplaced = event.fromExtension === true
      && savedContextEvidence(ctx.sessionManager.getSessionId(), [event.compactionEntry]).lastCompaction?.engine === SOURCE_COMPACTION;
  });
  pi.on('message_end', (event, ctx) => {
    if (!allowed(ctx) || event.message?.role !== 'assistant' || !event.message.usage || requestMode === null) return;
    const usage = event.message.usage;
    const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const cost = usage.cost?.total;
    lastUsage = { mode: requestMode, input: count(usage.input), cacheRead: count(usage.cacheRead),
      cacheWrite: count(usage.cacheWrite), output: count(usage.output), totalTokens: count(usage.totalTokens),
      reportedCostUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
      costAuthority: 'pi-or-provider-reported-not-billing-reconciled', automaticSavingsComparison: false };
    requestMode = null;
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (!allowed(ctx)) return;
    const options = event.systemPromptOptions ?? {};
    const active = new Set(pi.getActiveTools());
    const schemas = pi.getAllTools().filter((tool) => active.has(tool.name))
      .map(({ name, description, parameters }) => ({ name, description, parameters }));
    promptStats = { bytes: Buffer.byteLength(event.systemPrompt), logicalToolSchemaBytes: Buffer.byteLength(JSON.stringify(schemas)),
      providerWireFormatMeasured: false, contextFiles: options.contextFiles?.length ?? 0,
      contextFileBytes: (options.contextFiles ?? []).reduce((n, f) => n + Buffer.byteLength(f.content ?? ''), 0),
      skillDescriptions: options.skills?.length ?? 0, units: 'utf8-bytes-not-tokens' };
    // Never remove/replace system instructions or automatically classify them as optional.
  });
  pi.on('context', (event, ctx) => {
    if (!allowed(ctx)) return;
    if (!pi.getActiveTools().includes('mira_memory')) { requestMode = 'recall-tool-unavailable'; lastStats = null; return; }
    try {
      const branch = ctx.sessionManager.getBranch(), mode = contextMode(branch);
      requestMode = mode;
      if (mode === 'off') return;
      const index = sourceIndex(ctx.sessionManager.getSessionId(), branch);
      const projection = sourceCompaction
        ? projectContextWithNote(event.messages, index.sessionId, branch, index)
        : projectContext(event.messages, index);
      lastStats = { ...projection.stats, mode };
      const card = projectWorkingCard(index.sessionId, branch, index);
      lastStats.workingCard = { status: card.status, reason: card.reason ?? null };
      const note = card.status === 'missing' ? workingNote(branch, index) : null;
      if (card.status === 'current' && !projection.stats.noteProjected) projection.messages.push({ role: 'custom', customType: CARD_KIND,
        content: memoryJson(card), display: false, timestamp: 0 });
      if (note) projection.messages.push({ role: 'custom', customType: NOTE_KIND,
        content: memoryJson(note), display: false, timestamp: 0 });
      lastStats.afterBytes = Buffer.byteLength(JSON.stringify(projection.messages));
      lastStats.savedBytes = lastStats.beforeBytes - lastStats.afterBytes;
      if (mode === 'audit') return;
      return { messages: projection.messages };
    } catch {
      // Projection failure preserves original context, NOT permission to dispatch
      // forbidden work. This extension is not a financial/security admission gate.
      requestMode = 'fallback-original';
      lastStats = { mode: 'fallback-original', extraInferenceCalls: 0 };
      ctx.ui.setStatus('mira-context', 'Mira context: original-context fallback');
      return;
    }
  });
  pi.on('session_shutdown', (_event, ctx) => { lastStats = null; promptStats = null; lastUsage = null; requestMode = null; lastCompactionPreview = null; ctx.ui.setStatus('mira-context', undefined); });
}
