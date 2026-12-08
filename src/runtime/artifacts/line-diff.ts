/** Compact, bounded line-by-line diff for workspace review and UI display. */

export type DiffLine = Readonly<{ kind: 'ctx' | 'add' | 'del'; text: string }>;
export type LineDiff = Readonly<{
  added: number;
  removed: number;
  truncated: boolean;
  lines: readonly DiffLine[];
}>;

const MAX_COMPARE_LINES = 600;
const MAX_OUTPUT_LINES = 240;

export function buildLineDiff(before: string | null, after: string): LineDiff {
  const a = before === null ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  if (a.length === 0) {
    const truncated = b.length > MAX_OUTPUT_LINES;
    const shown = b.slice(0, MAX_OUTPUT_LINES).map(text => ({ kind: 'add' as const, text }));
    return { added: b.length, removed: 0, truncated, lines: shown };
  }
  if (a.length > MAX_COMPARE_LINES || b.length > MAX_COMPARE_LINES) {
    const delLines = a.slice(0, 60).map(text => ({ kind: 'del' as const, text }));
    const addLines = b.slice(0, 60).map(text => ({ kind: 'add' as const, text }));
    return { added: b.length, removed: a.length, truncated: true, lines: [...delLines, ...addLines] };
  }
  // LCS table
  const m = a.length, n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? (dp[i + 1]![j + 1]! + 1) : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const raw: DiffLine[] = [];
  let i = 0, j = 0, added = 0, removed = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ kind: 'ctx', text: a[i]! });
      i++; j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      raw.push({ kind: 'del', text: a[i]! });
      removed++; i++;
    } else {
      raw.push({ kind: 'add', text: b[j]! });
      added++; j++;
    }
  }
  while (i < m) { raw.push({ kind: 'del', text: a[i]! }); removed++; i++; }
  while (j < n) { raw.push({ kind: 'add', text: b[j]! }); added++; j++; }

  // Keep changed lines plus up to 2 context lines around each change.
  const keep = new Uint8Array(raw.length);
  for (let k = 0; k < raw.length; k++) {
    if (raw[k]!.kind !== 'ctx') {
      for (let c = Math.max(0, k - 2); c <= Math.min(raw.length - 1, k + 2); c++) keep[c] = 1;
    }
  }
  const filtered: DiffLine[] = [];
  for (let k = 0; k < raw.length; k++) {
    if (keep[k]) filtered.push(raw[k]!);
  }
  const truncated = filtered.length > MAX_OUTPUT_LINES;
  return { added, removed, truncated, lines: truncated ? filtered.slice(0, MAX_OUTPUT_LINES) : filtered };
}
