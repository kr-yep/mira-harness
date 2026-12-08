// Installed SDK + real temporary SQLite, but fake credentials and local SSE.
// This is NOT a live trial entry point, and never reads the real auth store.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { loadPiSDK } from '../../src/pi/pi-sdk.mjs';
import { CodexTrialJournal, runCodexSyntheticTurn } from '../../qualification/lib/codex-subscription-trial.mjs';

process.env.PI_OFFLINE = '1'; process.env.PI_TELEMETRY = '0'; process.env.PI_SKIP_VERSION_CHECK = '1';
let escapedHttpAttempts = 0, interceptedPostCalls = 0;
globalThis.fetch = async () => { escapedHttpAttempts++; throw Error('offline-network-disabled'); };
const directory = await mkdtemp(join(tmpdir(), 'mira-codex-offline-'));
process.env.PI_CODING_AGENT_DIR = directory;
let journal;
try {
  const { root } = await loadPiSDK();
  const { stream } = await import(pathToFileURL(join(root, 'node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js')).href);
  const accountId = 'synthetic-offline-only';
  const access = `offline.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } })).toString('base64url')}.not-a-signature`;
  const observe = async () => ({ available: true, observedAt: new Date().toISOString(), observation: {
    plan: 'prolite', accountMatches: true, ordinaryUsageAllowed: true, limitReached: false,
    primaryUsedPercent: 5, secondaryUsedPercent: 10, creditsPresent: true, hasCredits: false,
    unlimitedCredits: false, creditBalanceIsZero: true, spendControlReached: false,
  } });
  const post = async (_url, options) => {
    interceptedPostCalls++; assert.equal(options.redirect, 'error');
    assert.equal(new Headers(options.headers).get('authorization'), `Bearer ${access}`);
    const text = `合成草稿第${interceptedPostCalls}版：${interceptedPostCalls === 1 ? 8 : 6}人；日期與場地待確認，費用未知，未寄送。`;
    const item = { type: 'message', id: 'synthetic-msg', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] };
    const events = [
      { type: 'response.created', response: { id: 'synthetic-response', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: item.id, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: item.id, text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'synthetic-response', status: 'completed', output: [item],
        service_tier: 'default', usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20,
          input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  };
  for (let i = 1; i <= 3; i++) {
    journal = new CodexTrialJournal(join(directory, 'trial.sqlite'));
    const r = await runCodexSyntheticTurn({ journal, send: stream, credential: { access, accountId }, observe,
      admitSubscriptionOnly: async () => true, // test fixture, never evidence about a real account
      post });
    assert.equal(r.kind, 'synthetic-draft-received'); assert.equal(r.sequence, i);
    assert.match(r.text, new RegExp(`合成草稿第${i}版`));
    journal.close(); journal = undefined;
  }
  journal = new CodexTrialJournal(join(directory, 'trial.sqlite'));
  const fourth = await runCodexSyntheticTurn({ journal, observe, send: stream, post });
  assert.equal(fourth.postAttempts, 0); assert.equal(interceptedPostCalls, 3); assert.equal(escapedHttpAttempts, 0);
  console.log(JSON.stringify({ kind: 'offline-codex-workflow', interceptedPostCalls, escapedHttpAttempts,
    mockJournalAttempts: journal.entries().length, persistedAcrossReopen: true, fourthBlocked: true,
    liveInferenceCalls: 0, liveTrialCallsConsumed: 0, credentialsRead: false, publicBudgetTouched: false }));
} finally { journal?.close(); await rm(directory, { recursive: true, force: true }); }
