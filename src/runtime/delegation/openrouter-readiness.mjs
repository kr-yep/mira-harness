import { checkOpenRouterKey, openRouterRequest } from '../../providers/openrouter-http.mjs';
import { readPiOpenRouterCredential } from '../providers/pi-openrouter-auth.ts';

const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

// Host-only observation. No grants, monthly opening writes, worker activation, or model calls.
// /credits is lifetime account accounting; /key is a separate key allowance.
export async function inspectOpenRouterReadiness({ piCli, credentialReader = readPiOpenRouterCredential,
  fetchImpl = globalThis.fetch, offline, timeoutMs = 30000 } = {}) {
  const report = {
    route: 'openrouter', credentialSource: 'pi', authenticated: false,
    key: { status: 'unknown' },
    accountCredits: { status: 'unknown', balanceVerified: false },
    accountMonthlyOpening: { status: 'unverified', currentMonthSpendUsd: null },
    byok: { status: 'unverified' }, creditsOnly: { status: 'unverified' },
    routes: {
      free: { workerReady: false, billingMode: 'zero-priced-only', creditsOnlyRequired: false,
        blockers: ['authentication-unverified','fixed-zero-price-endpoint-unverified','free-quota-unverified',
          'account-monthly-opening-unverified','runtime-spending-authorization-unverified'] },
      paid: { workerReady: false, billingMode: 'credits-only', creditsOnlyRequired: true, blockers: [] },
    },
    workerReady: false, blockers: [], requiredNextSteps: [],
  };
  let apiKey;
  try {
    apiKey = await credentialReader(piCli);
    if (typeof apiKey !== 'string' || !apiKey.trim() || /[\r\n]/.test(apiKey)) throw new Error();
  } catch {
    report.blockers.push('pi-openrouter-credential-unavailable');
    report.routes.paid.blockers = [...report.blockers];
    report.requiredNextSteps.push('verify-pi-openrouter-authentication');
    return report;
  }
  const options = { apiKey, fetchImpl, offline, timeoutMs };
  try {
    const key = await checkOpenRouterKey(options);
    if (key.keyLimitUsd !== null && key.keyRemainingUsd !== null && key.keyRemainingUsd > key.keyLimitUsd) {
      throw new Error();
    }
    report.authenticated = true;
    report.key = { status: 'verified', ...key };
    if (key.keyRemainingUsd === 0) report.blockers.push('key-allowance-exhausted');
    if (key.keyReset !== 'monthly' || key.keyLimitUsd === null || key.keyRemainingUsd === null) {
      report.blockers.push('monthly-key-cap-unverified');
      report.requiredNextSteps.push('verify-owner-approved-monthly-key-cap');
    }
  } catch {
    report.blockers.push('key-status-unavailable-or-invalid');
    report.requiredNextSteps.push('verify-key-status');
  }
  // Preserve key observations even when this endpoint is denied or returns malformed data.
  try {
    const { data } = await openRouterRequest('/credits', options);
    if (!data || !nonnegative(data.total_credits) || !nonnegative(data.total_usage)) throw new Error();
    const balanceUsd = data.total_credits - data.total_usage;
    if (!Number.isFinite(balanceUsd)) throw new Error();
    report.accountCredits = { status: 'verified', balanceVerified: true,
      totalCreditsUsd: data.total_credits, lifetimeUsageUsd: data.total_usage, balanceUsd };
    if (balanceUsd <= 0) report.blockers.push('account-credits-exhausted');
  } catch {
    report.blockers.push('account-credits-unavailable-or-invalid');
    report.requiredNextSteps.push('verify-account-credits-balance');
  }
  report.blockers.push('account-monthly-opening-unverified', 'byok-and-credits-only-unverified',
    'runtime-spending-authorization-unverified');
  report.requiredNextSteps.push('verify-account-wide-current-month-spend-and-confirm-authorized-opening',
    'verify-byok-configuration-and-credits-only-policy-with-authorized-management-evidence',
    'verify-owner-grants-and-durable-reservation-settlement-before-worker-activation');
  if (report.authenticated) report.routes.free.blockers = report.routes.free.blockers.filter(item => item !== 'authentication-unverified');
  report.routes.paid.blockers = [...report.blockers];
  return report;
}
