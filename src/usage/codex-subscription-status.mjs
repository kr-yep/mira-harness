import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Passive endpoint used by the official Codex client. Never opt into reserve,
// redeem/reset credits, purchase, change account settings, or follow redirects.
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
// Official codex-backend-openapi-models RateLimitStatusPayload::PlanType.
// Preserve plan distinctions; a business usage-based plan is not personal Pro.
const PLAN_TYPES = new Set(['guest', 'free', 'go', 'plus', 'pro', 'prolite', 'free_workspace', 'team',
  'self_serve_business_prolite', 'self_serve_business_usage_based', 'business', 'ent26',
  'enterprise_cbp_automation', 'enterprise_cbp_usage_based', 'education', 'quorum', 'k12',
  'enterprise', 'edu', 'edu_plus', 'edu_pro', 'unknown']);
const bool = x => typeof x === 'boolean' ? x : null;
const percent = x => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 100 ? x : null;
const window = x => x && typeof x === 'object' && !Array.isArray(x) ? {
  usedPercent: percent(x.used_percent),
  durationSeconds: Number.isSafeInteger(x.limit_window_seconds) && x.limit_window_seconds > 0 ? x.limit_window_seconds : null,
  resetsAt: Number.isSafeInteger(x.reset_at) && x.reset_at > 0 && Number.isFinite(new Date(x.reset_at * 1000).getTime())
    ? new Date(x.reset_at * 1000).toISOString() : null,
} : null;

export function decodeExistingCodexCredential(raw, now = Date.now()) {
  try {
    const a = JSON.parse(raw)?.['openai-codex'];
    if (a?.type !== 'oauth' || typeof a.access !== 'string' || /\s/.test(a.access)
        || !Number.isFinite(a.expires) || a.expires <= now + 60000) throw new Error();
    const parts = a.access.split('.'); if (parts.length !== 3) throw new Error();
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const accountId = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
    if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)
        || (a.accountId !== undefined && a.accountId !== accountId)) throw new Error();
    return Object.freeze({ access: a.access, accountId });
  } catch { throw new Error('existing-codex-oauth-unavailable-or-expiring'); }
}

export function summarizeCodexUsage(p, accountId) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('codex-usage-unavailable');
  const limit = p.rate_limit, credits = p.credits;
  return {
    plan: PLAN_TYPES.has(p.plan_type) ? p.plan_type : 'unknown',
    accountMatches: typeof p.account_id === 'string' ? p.account_id === accountId : null,
    ordinaryUsageAllowed: bool(limit?.allowed), limitReached: bool(limit?.limit_reached),
    primaryUsedPercent: percent(limit?.primary_window?.used_percent),
    secondaryUsedPercent: percent(limit?.secondary_window?.used_percent),
    primaryWindow: window(limit?.primary_window), secondaryWindow: window(limit?.secondary_window),
    creditsPresent: credits !== null && typeof credits === 'object' && !Array.isArray(credits),
    hasCredits: bool(credits?.has_credits), unlimitedCredits: bool(credits?.unlimited),
    creditBalanceIsZero: typeof credits?.balance === 'string' && credits.balance.length <= 64
      && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(credits.balance) ? /^0(?:\.0+)?$/.test(credits.balance)
      : typeof credits?.balance === 'number' && Number.isFinite(credits.balance) && credits.balance >= 0 ? credits.balance === 0 : null,
    spendControlReached: bool(p.spend_control?.reached),
    // A snapshot is not a reservation, an auto-top-up setting, or a per-request
    // "included subscription only" instruction. Never promote it to a grant.
    subscriptionOnlyEnforced: false,
  };
}

async function boundedJson(response) {
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel(); throw new Error('codex-usage-unavailable');
  }
  const reader = response.body?.getReader(); if (!reader) throw new Error('codex-usage-unavailable');
  let bytes = 0; const chunks = [];
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      bytes += value.byteLength; if (bytes > 65536) throw new Error('codex-usage-unavailable');
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

/** @param {{agentDir?: string, fetchImpl?: typeof fetch, readAuth?: (path: string) => Promise<string>, now?: () => number, signal?: AbortSignal}} [options] */
export async function readCodexSubscriptionStatus({ agentDir, fetchImpl = globalThis.fetch,
  readAuth = path => readFile(path, 'utf8'), now = Date.now, signal } = {}) {
  let authenticatedGetAttempts = 0;
  try {
    if (signal?.aborted || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || typeof agentDir !== 'string' || !agentDir)
      throw new Error('codex-usage-unavailable');
    const raw = await readAuth(join(agentDir, 'auth.json'));
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 1048576) throw new Error('codex-usage-unavailable');
    const { access, accountId } = decodeExistingCodexCredential(raw, now());
    const stop = signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000);
    if (stop.aborted) throw new Error('codex-usage-unavailable');
    authenticatedGetAttempts++;
    const response = await fetchImpl(USAGE_URL, { method: 'GET', redirect: 'error', cache: 'no-store', signal: stop,
      headers: { Authorization: `Bearer ${access}`, 'ChatGPT-Account-Id': accountId, Accept: 'application/json' } });
    const observation = summarizeCodexUsage(await boundedJson(response), accountId);
    return { kind: 'codex-subscription-status', observedAt: new Date(now()).toISOString(), available: true,
      observation, authenticatedGetAttempts, inferenceCalls: 0, credentialsModified: false, settingsModified: false,
      // This command observes usage; it neither grants nor starts execution.
      // Do not mistake its false readiness for a universal need to ask about
      // payment settings, or mistake quota alone for an atomic credit switch.
      readyForTrial: false, reason: 'observation-only-no-execution-admission' };
  } catch {
    // No raw response, credentials, account IDs, or exception bodies escape.
    return { kind: 'codex-subscription-status', available: false, authenticatedGetAttempts, inferenceCalls: 0,
      credentialsModified: false, settingsModified: false, readyForTrial: false, reason: 'codex-usage-unavailable' };
  }
}
