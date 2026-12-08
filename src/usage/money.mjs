// Monetary values are safe integer micro-USD. Never silently round charges down.
export const USD = 1_000_000;
export const MONTHLY_LIMIT = 100 * USD;

export function amount(value, name = 'amount') {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

export function tokenCost(tokens, rateMicrosPerMillion) {
  amount(tokens, 'tokens');
  amount(rateMicrosPerMillion, 'rate');
  const cost = (BigInt(tokens) * BigInt(rateMicrosPerMillion) + 999_999n) / 1_000_000n;
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('cost overflow');
  return Number(cost);
}

export function sumAmounts(...values) {
  const sum = values.reduce((total, value) => total + BigInt(amount(value)), 0n);
  if (sum > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount overflow');
  return Number(sum);
}
