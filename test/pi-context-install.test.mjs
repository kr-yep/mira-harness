import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, access, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installContextShim } from '../scripts/install-pi-context.mjs';

test('local installer is idempotent, never overwrites owner edits and rolls back only its own shim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mira-context-install-'));
  try {
    const root = join(dir, 'synthetic-project'), agentDir = join(dir, 'synthetic-agent');
    const target = join(agentDir, 'extensions/mira-context.ts');
    const run = (action) => installContextShim({ root, agentDir, action });
    assert.equal((await run('install')).changed, true);
    const installed = await readFile(target, 'utf8');
    assert.equal((await run('install')).changed, false);
    await writeFile(target, 'owner-modified');
    await assert.rejects(run('install'), /existing-extension-conflict/);
    await assert.rejects(run('uninstall'), /existing-extension-conflict/);
    assert.equal(await readFile(target, 'utf8'), 'owner-modified');
    await writeFile(target, installed);
    assert.equal((await run('uninstall')).changed, true);
    await assert.rejects(access(target));
    assert.equal((await run('uninstall')).changed, false);
    await assert.rejects(run('other-action'), /invalid-action/);
    await mkdir(target);
    await assert.rejects(run('install'), /existing-extension-conflict/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
