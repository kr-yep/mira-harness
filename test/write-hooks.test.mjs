import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { MainJournal } from '../src/runtime/main/main-journal.ts';
import { WorkspaceFiles } from '../src/runtime/artifacts/workspace-files.ts';
import { validateWriteHooks, matchingWriteHooks } from '../src/runtime/artifacts/write-hooks.ts';

test('validateWriteHooks and matchingWriteHooks filter strictly by changed file extension', () => {
  assert.throws(() => validateWriteHooks([{ id: 'x', extensions: ['ts'], description: 'bad ext', executable: process.execPath, args: [], timeoutMs: 1000 }]), /invalid-write-hook-profile/);
  assert.throws(() => validateWriteHooks([{ id: 'x', extensions: ['.ts'], description: 'rel', executable: 'node', args: [], timeoutMs: 1000 }]), /invalid-write-hook-profile/);

  const hooks = validateWriteHooks([
    { id: 'ts-check', extensions: ['.ts'], description: 'TS check', executable: process.execPath, args: ['-v'], timeoutMs: 5000 },
    { id: 'json-check', extensions: ['.json'], description: 'JSON check', executable: process.execPath, args: ['-v'], timeoutMs: 5000 },
  ]);
  assert.deepEqual(matchingWriteHooks(hooks, ['docs/readme.md']), []);
  assert.deepEqual(matchingWriteHooks(hooks, ['src/app.ts']).map(h => h.id), ['hook:ts-check']);
  assert.deepEqual(matchingWriteHooks(hooks, ['src/app.ts', 'config.json']).map(h => h.id), ['hook:ts-check', 'hook:json-check']);
});

test('WorkspaceFiles runs extension-matched writeHooks on candidate copy and blocks invalid writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-write-hooks-'));
  const wsRoot = join(dir, 'workspace');
  const stateDir = join(dir, 'state');
  mkdirSync(join(wsRoot, 'docs'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(wsRoot, 'docs', 'notes.md'), '# hello\n', 'utf8');
  writeFileSync(join(wsRoot, 'docs', 'data.json'), '{"ok":true}\n', 'utf8');

  // Hook script that strictly requires docs/data.json to contain `"version": 2`
  const hookScript = join(dir, 'json-hook.mjs');
  writeFileSync(hookScript, `
    import { readFileSync } from 'node:fs';
    const data = JSON.parse(readFileSync('docs/data.json', 'utf8'));
    if (data.version !== 2) {
      console.error('missing version: 2');
      process.exit(1);
    }
  `, 'utf8');

  const authority = new WorkAuthority(join(stateDir, 'work.sqlite'));
  const grant = { id: 'g', provider: 'faux', model: 'faux-1', maxCalls: 10, expiresAt: Date.now() + 60000 };
  const journal = new MainJournal(join(stateDir, 'main.sqlite'), grant);
  const work = authority.create('hook-work');
  const binding = { workId: work.id, revision: work.revision };

  try {
    const ws = new WorkspaceFiles(authority, journal, binding, {
      root: wsRoot,
      files: ['docs/notes.md', 'docs/data.json'],
      writablePaths: ['docs/notes.md', 'docs/data.json'],
      execution: 'trusted-local',
      checks: [{
        id: 'always-ok',
        description: 'noop check',
        executable: process.execPath,
        args: ['-e', 'process.exit(0)'],
        timeoutMs: 5000,
      }],
      writeHooks: [{
        id: 'json-version-guard',
        extensions: ['.json'],
        description: 'Require version 2 in JSON files',
        executable: process.execPath,
        args: [hookScript],
        timeoutMs: 5000,
      }],
    }, stateDir);

    // 1. Editing .md file does NOT trigger .json hook (even though data.json lacks version: 2)
    ws.readFiles(['docs/notes.md']);
    const mdRes = await ws.write([{ path: 'docs/notes.md', bytes: Buffer.from('# updated\n', 'utf8') }], 'read', { drafter: 'test' });
    assert.deepEqual(mdRes.written, ['docs/notes.md']);

    // 2. Editing .json file with invalid content IS blocked by json-version-guard hook
    ws.readFiles(['docs/data.json']);
    const badJson = await ws.write([{ path: 'docs/data.json', bytes: Buffer.from('{"version":1}\n', 'utf8') }], 'read', { drafter: 'test' });
    assert.deepEqual(badJson.written, []);
    assert.equal(badJson.check?.id, 'hook:json-version-guard');
    assert.match(badJson.check?.output ?? '', /missing version: 2/);
    assert.equal(readFileSync(join(wsRoot, 'docs', 'data.json'), 'utf8'), '{"ok":true}\n');

    // 3. Editing .json file with valid content passes hook and writes cleanly
    const goodJson = await ws.write([{ path: 'docs/data.json', bytes: Buffer.from('{"version":2}\n', 'utf8') }], 'read', { drafter: 'test' });
    assert.deepEqual(goodJson.written, ['docs/data.json']);
    assert.equal(readFileSync(join(wsRoot, 'docs', 'data.json'), 'utf8'), '{"version":2}\n');
  } finally {
    journal.close();
    authority.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
