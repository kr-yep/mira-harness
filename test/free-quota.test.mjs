import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { FreeQuota } from '../src/runtime/usage/free-quota.ts';

const instant = Date.parse('2026-10-06T10:00:00Z');
const observation = { startedAt: instant, observedAt: instant, used: 0, limit: 1000, remaining: 1000 };
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mira-free-'));
  const closers = [];
  t.after(async () => { for (const close of closers.reverse()) await close();
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep + 'mira-free-'));
    rmSync(dir, { recursive: true, force: true }); });
  return { dir, closers };
}

test('quota survives reopen, rejects duplicates, serializes reservations and enforces rolling minute', t => {
  const { dir, closers } = directory(t); const filename = join(dir, 'quota.sqlite');
  let quota = new FreeQuota(filename);
  for (let i = 0; i < 20; i++) quota.reserve(`id:${i}`, observation, instant);
  quota.close(); quota = new FreeQuota(filename); closers.push(() => quota.close());
  assert.equal(quota.count('2026-10-06'), 20);
  assert.throws(() => quota.reserve('id:0', observation, instant), /duplicate/);
  assert.throws(() => quota.reserve('next', observation, instant), /minute-limit/);
  assert.throws(() => quota.reserve('clock', { ...observation, startedAt: instant - 1, observedAt: instant - 1 }, instant - 1), /clock-regressed/);
  const next = instant + 60_001;
  quota.reserve('next', { ...observation, startedAt: next, observedAt: next }, next);
  assert.equal(quota.count('2026-10-06'), 21);
});

test('quota uses UTC rollover, fails closed on stale data and counts unknown attempts against remaining capacity', t => {
  const { dir, closers } = directory(t); const filename = join(dir, 'quota.sqlite');
  const one = new FreeQuota(filename), two = new FreeQuota(filename);
  closers.push(() => one.close(), () => two.close());
  const last = { ...observation, used: 999, remaining: 1 };
  one.reserve('last', last, instant);
  assert.throws(() => two.reserve('parallel', last, instant), /daily-limit/);
  assert.throws(() => one.reserve('stale', last, instant + 30_001), /observation/);
  const tomorrow = Date.parse('2026-10-07T00:00:01Z');
  two.reserve('new-day', { ...observation, startedAt: tomorrow, observedAt: tomorrow }, tomorrow);
  assert.equal(one.count('2026-10-06'), 1); assert.equal(one.count('2026-10-07'), 1);
});
