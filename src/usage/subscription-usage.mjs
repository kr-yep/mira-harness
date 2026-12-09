// An observation, not a reservation, permission, or a billing-mode switch.
// Callers still admit the current owner policy before sending a request.
export function observeIncludedHeadroom(status, now = Date.now(), maxUsedPercent = 80) {
  const o = status?.observation, age = now - Date.parse(status?.observedAt);
  return Number.isInteger(maxUsedPercent) && maxUsedPercent>0 && maxUsedPercent<=90
    && status?.available === true && Number.isFinite(age) && age >= 0 && age <= 3000
    && ['plus', 'pro', 'prolite'].includes(o?.plan) && o.accountMatches === true
    && o.ordinaryUsageAllowed === true && o.limitReached === false
    && typeof o.primaryUsedPercent === 'number' && o.primaryUsedPercent >= 0 && o.primaryUsedPercent < maxUsedPercent
    && (o.secondaryUsedPercent === null || typeof o.secondaryUsedPercent === 'number' && o.secondaryUsedPercent >= 0 && o.secondaryUsedPercent < maxUsedPercent)
    && o.creditsPresent === true && o.hasCredits === false && o.unlimitedCredits === false
    && o.creditBalanceIsZero === true && o.spendControlReached === false;
}
