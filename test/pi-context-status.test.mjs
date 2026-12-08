import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_BUILD, RUNTIME_KIND, savedContextEvidence } from '../src/pi/pi-context-status.mjs';
import { SOURCE_COMPACTION, sourceHash } from '../src/pi/pi-source-compaction.mjs';
const receipt = { type: 'custom', id: 'load', customType: RUNTIME_KIND,
  data: { sessionId: 's', build: CONTEXT_BUILD, sourceCompaction: true, unrelatedPrivateField: 'NEVER-COPY' } };
const summary = '{"fixture":"source-based"}';
const compaction = { type: 'compaction', id: 'c', fromHook: true, summary,
  details: { kind: SOURCE_COMPACTION, summaryHash: sourceHash(summary) } };
const reply = (stopReason = 'stop') => ({ type: 'message', message: { role: 'assistant', stopReason,
  content: [{ type: 'thinking', thinking: 'NEVER-COPY' }],
  usage: { input: 2, cacheRead: 300, cacheWrite: 0, output: 9 } } });

test('saved loading evidence is scoped metadata, not current process liveness', () => {
  const evidence = savedContextEvidence('s', [receipt]);
  assert.equal(evidence.lastLoad.build, CONTEXT_BUILD);
  assert.equal(evidence.lastLoad.historicalOnly, true);
  assert.equal(evidence.processLivenessProvenBySavedEntries, false);
  assert.equal(savedContextEvidence('fork', [receipt]).lastLoad, null);
  assert.ok(!JSON.stringify(evidence).includes('NEVER-COPY'));
});
test('native, unverified hooks, and hash-matching source results remain distinct', () => {
  assert.equal(savedContextEvidence('s', []).lastCompaction, null);
  assert.equal(savedContextEvidence('s', [{ ...compaction, fromHook: false }]).lastCompaction.engine, 'native-or-unmarked');
  assert.equal(savedContextEvidence('s', [{ ...compaction, summary: 'changed' }]).lastCompaction.engine, 'other-or-unverified-hook');
  const evidence = savedContextEvidence('s', [compaction]);
  assert.equal(evidence.lastCompaction.engine, SOURCE_COMPACTION);
  assert.equal(evidence.lastCompaction.usageRecorded, false);
  assert.equal(evidence.lastCompaction.postCompactionReplyRecorded, false);
  assert.equal(evidence.semanticCompletenessProven, false);
});
test('legacy source receipts remain historical v1, not mislabeled as the new engine', () => {
  const old = { ...compaction, details: { ...compaction.details, kind: 'mira-source-spine/v1' } };
  assert.equal(savedContextEvidence('s', [old]).lastCompaction.engine, 'mira-source-spine/v1');
  assert.equal(savedContextEvidence('s', [{ ...old, summary: 'changed' }]).lastCompaction.engine, 'other-or-unverified-hook');
});

test('post-compaction prompt usage excludes output and ignores pre-compaction/error/aborted responses', () => {
  assert.equal(savedContextEvidence('s', [reply(), compaction, reply('error'), reply('aborted')])
    .lastCompaction.firstPostCompactionPromptTokens, null);
  const evidence = savedContextEvidence('s', [compaction, reply()]);
  assert.equal(evidence.lastCompaction.firstPostCompactionPromptTokens, 302);
  assert.equal(evidence.lastCompaction.postCompactionReplyRecorded, true);
  assert.ok(!JSON.stringify(evidence).includes('NEVER-COPY'));
});
