import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildLineDiff } from '../src/runtime/artifacts/line-diff.ts';
import { WorkspaceFiles } from '../src/runtime/artifacts/workspace-files.ts';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { MainJournal } from '../src/runtime/main/main-journal.ts';

test('buildLineDiff computes accurate line additions, deletions, and context', () => {
  const diff = buildLineDiff('a\nb\nc\nd', 'a\nb-edited\nc\nd\ne');
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(diff.truncated, false);
  assert.ok(diff.lines.some(l => l.kind === 'del' && l.text === 'b'));
  assert.ok(diff.lines.some(l => l.kind === 'add' && l.text === 'b-edited'));
  assert.ok(diff.lines.some(l => l.kind === 'add' && l.text === 'e'));
});

test('WorkspaceFiles.recentDiffs and restoreBackup recover replaced content without losing current version', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-diff-'));
  const root = join(dir, 'ws'), state = join(dir, 'state');
  mkdirSync(join(root, 'documents'), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(join(root, 'documents', 'notes.md'), 'line 1\nline 2\n');

  const authority = new WorkAuthority(join(state, 'authority.sqlite'));
  authority.create('w1');
  const journal = new MainJournal(join(state, 'main.sqlite'), {
    id: 'test-grant', provider: 'local-openai', model: 'Cyber-Frost-35B', maxCalls: 100, expiresAt: Date.now() + 86400000,
  });
  t.after(() => { journal.close(); authority.close(); rmSync(dir, { recursive: true, force: true }); });
  const binding = { workId: 'w1', revision: 1 };
  const okCheck = async () => ({ state: 'passed', exitCode: 0, stdout: '', stderr: '', wallMs: 1 });
  const ws = new WorkspaceFiles(authority, journal, binding, {
    root, files: ['documents/notes.md'], writablePaths: ['documents/notes.md'],
    execution: 'trusted-local',
    checks: [{ id: 'ok', description: 'ok', executable: process.execPath, args: ['-e', ''], timeoutMs: 5000 }],
  }, state, okCheck);

  ws.readFiles(['documents/notes.md']);
  const written = await ws.write([{ path: 'documents/notes.md', bytes: Buffer.from('line 1\nline 2 updated\nline 3\n', 'utf8') }], 'read', { drafter: 'main' });
  assert.deepEqual(written.written, ['documents/notes.md']);

  const diffs = ws.recentDiffs();
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].path, 'documents/notes.md');
  assert.equal(diffs[0].restorable, true);
  assert.equal(diffs[0].diff.added, 2);
  assert.equal(diffs[0].diff.removed, 1);

  const restored = ws.restoreBackup(diffs[0].writeId, 'documents/notes.md');
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(join(root, 'documents', 'notes.md'), 'utf8'), 'line 1\nline 2\n');
  // Restoring also recorded a new backup so the updated version is still recoverable.
  const diffsAfter = ws.recentDiffs();
  assert.equal(diffsAfter.length, 2);
  assert.equal(diffsAfter[0].drafter, 'owner-restore');
  assert.equal(diffsAfter[0].restorable, true);
});
