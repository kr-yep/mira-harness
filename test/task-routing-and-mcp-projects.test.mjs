import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadTaskRoutingSheet, TaskPreferenceTracker, resolveTaskRoutingView } from '../src/runtime/main/task-routing.ts';
import { quotaEcoTier, reserveDecision } from '../src/runtime/usage/quota-reserve.ts';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { MainJournal } from '../src/runtime/main/main-journal.ts';
import { WorkspaceFiles } from '../src/runtime/artifacts/workspace-files.ts';
import { LocalMcpClient } from '../src/runtime/mcp/mcp-client.ts';

test('TaskPreferenceTracker promotes after 2 consecutive identical choices and keeps learned routes', () => {
  const sheet = loadTaskRoutingSheet();
  assert.ok(sheet.tasks.length >= 5);

  let saved;
  const tracker = new TaskPreferenceTracker({ load: () => saved, save: s => { saved = s; } });

  const first = tracker.recordSelection('creative-writing', 'claude-agent', 1000);
  assert.equal(first.promoted, false);
  assert.equal(first.streak, 1);

  // Different choice resets streak
  const switched = tracker.recordSelection('creative-writing', 'openrouter', 2000);
  assert.equal(switched.promoted, false);
  assert.equal(switched.streak, 1);

  // Second consecutive identical choice promotes to learned preference
  const second = tracker.recordSelection('creative-writing', 'openrouter', 3000);
  assert.equal(second.promoted, true);
  assert.equal(second.learned?.route, 'openrouter');

  // Eco-tier computation: reserve=20% (maxUsed=80%) -> conserve band is 60%..79.9% used
  const mkSnap = used => ({
    kind: 'provider-quota-observations', admission: 'observation-only', state: 'settled',
    readAt: 1, clockRegressed: false, maxAgeMs: 60000, refreshAllowedInMs: 0,
    routes: { openai: { state: 'observed', stale: false, windows: [{ id: 'w', usedPercent: used }] } },
  });
  assert.equal(quotaEcoTier(reserveDecision(mkSnap(30), 'openai', 80), 80), 'abundant');
  assert.equal(quotaEcoTier(reserveDecision(mkSnap(65), 'openai', 80), 80), 'conserve');
  assert.equal(quotaEcoTier(reserveDecision(mkSnap(82), 'openai', 80), 80), 'reserved');

  const view = resolveTaskRoutingView(sheet, tracker.snapshot(), {
    agy: 'conserve',
    openrouter: 'abundant',
  });
  const writeTask = view.find(t => t.id === 'creative-writing');
  assert.equal(writeTask?.recommended, 'openrouter');
  assert.equal(writeTask?.source, 'learned-preference');
});

test('eco conserve shifts an unlearned subscription task to an abundant non-paid fallback', () => {
  const sheet = loadTaskRoutingSheet();
  // The shipped creative-writing fallback is paid. Exercise the shift with a subscription fallback.
  const tasks = sheet.tasks.map(task => task.id === 'creative-writing' ? { ...task, ecoFallback: 'claude-agent' } : task);
  const view = resolveTaskRoutingView({ ...sheet, tasks }, { learned: {}, lastManual: {} }, {
    agy: 'conserve',
    'claude-agent': 'abundant',
  });
  const writeTask = view.find(t => t.id === 'creative-writing');
  assert.equal(writeTask?.recommended, 'claude-agent');
  assert.equal(writeTask?.source, 'eco-conserve-shift');
  assert.equal(writeTask?.defaultPrimary, 'agy');
});

test('multi-file code recommends local and never shifts automatically to paid OpenRouter', () => {
  const sheet = loadTaskRoutingSheet();
  assert.equal(sheet.updatedAt, '2026-12-13');
  const task = sheet.tasks.find(t => t.id === 'multi-file-code');
  assert.ok(task);
  const { primary, ecoFallback, escalation, review } = task;
  assert.deepEqual({ primary, ecoFallback, escalation, review }, {
    primary: 'local',
    ecoFallback: 'openrouter',
    escalation: 'pi-agent',
    review: 'cross-vendor-standard',
  });

  const view = resolveTaskRoutingView(sheet, { learned: {}, lastManual: {} }, {
    local: 'conserve',
    openrouter: 'abundant',
  });
  const codeTask = view.find(t => t.id === 'multi-file-code');
  assert.equal(codeTask?.recommended, 'local');
  assert.equal(codeTask?.source, 'sheet-default');
});

test('WorkspaceFiles emits Two-Strike escalationRecommended after 2 consecutive check failures and resets on success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-two-strike-'));
  const wsRoot = join(dir, 'ws');
  const stateDir = join(dir, 'state');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(wsRoot, 'doc.json'), '{"ok":true}\n', 'utf8');

  const authority = new WorkAuthority(join(stateDir, 'work.sqlite'));
  const journal = new MainJournal(join(stateDir, 'main.sqlite'), { id: 'g', provider: 'faux', model: 'faux-1', maxCalls: 10, expiresAt: Date.now() + 60000 });
  const work = authority.create('two-strike');
  const binding = { workId: work.id, revision: work.revision };

  try {
    const ws = new WorkspaceFiles(authority, journal, binding, {
      root: wsRoot,
      files: ['doc.json'],
      writablePaths: ['doc.json'],
      execution: 'trusted-local',
      checks: [{
        id: 'valid-json',
        description: 'Require valid JSON',
        executable: process.execPath,
        args: ['-e', 'JSON.parse(require("node:fs").readFileSync("doc.json","utf8"))'],
        timeoutMs: 5000,
      }],
    }, stateDir);

    ws.readFiles(['doc.json']);
    const fail1 = await ws.write([{ path: 'doc.json', bytes: Buffer.from('{bad1', 'utf8') }], 'read', { drafter: 'local' });
    assert.equal(fail1.written.length, 0);
    assert.equal(fail1.escalationRecommended, undefined);

    const fail2 = await ws.write([{ path: 'doc.json', bytes: Buffer.from('{bad2', 'utf8') }], 'read', { drafter: 'local' });
    assert.equal(fail2.written.length, 0);
    assert.equal(fail2.escalationRecommended, true);
    assert.equal(fail2.consecutiveFailures, 2);
    assert.match(fail2.escalationHint ?? '', /連續失敗 2 次/);

    // A valid write succeeds and resets consecutive failure counter
    const ok = await ws.write([{ path: 'doc.json', bytes: Buffer.from('{"ok":2}\n', 'utf8') }], 'read', { drafter: 'local' });
    assert.deepEqual(ok.written, ['doc.json']);

    const failAfterReset = await ws.write([{ path: 'doc.json', bytes: Buffer.from('{bad3', 'utf8') }], 'read', { drafter: 'local' });
    assert.equal(failAfterReset.escalationRecommended, undefined);
  } finally {
    journal.close();
    authority.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dev-projects-mcp lists, reads, searches safe project files and blocks secrets/traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-dev-mcp-'));
  mkdirSync(join(dir, 'tools', 'demo-app'), { recursive: true });
  writeFileSync(join(dir, 'tools', 'demo-app', 'README.md'), '# Demo App\nhello searchable token\n', 'utf8');
  writeFileSync(join(dir, 'tools', 'demo-app', '.env'), 'SECRET_KEY=topsecret\n', 'utf8');
  writeFileSync(join(dir, 'tools', 'demo-app', 'credentials.json'), '{"key":"nope"}\n', 'utf8');

  const mcpScript = resolve('scripts/dev-projects-mcp.mjs');
  const client = new LocalMcpClient({
    id: 'dev-projects',
    command: process.execPath,
    args: [mcpScript, '--root', dir],
    timeoutMs: 5000,
  });

  try {
    const tools = await client.connect();
    assert.deepEqual(tools.map(t => t.name), ['list_projects', 'read_project_file', 'search_projects']);

    const listed = JSON.parse((await client.callTool('list_projects', {})).text);
    assert.ok(listed.projects.some(p => p.path === 'tools/demo-app' && p.summary === '# Demo App'));

    const read = JSON.parse((await client.callTool('read_project_file', { path: 'tools/demo-app/README.md' })).text);
    assert.match(read.text, /hello searchable token/);

    const searched = JSON.parse((await client.callTool('search_projects', { query: 'searchable token' })).text);
    assert.equal(searched.matches.length, 1);
    assert.equal(searched.matches[0].path, 'tools/demo-app/README.md');

    // Secret files & traversal must be blocked
    const envRes = await client.callTool('read_project_file', { path: 'tools/demo-app/.env' });
    assert.equal(envRes.isError, true);
    const credRes = await client.callTool('read_project_file', { path: 'tools/demo-app/credentials.json' });
    assert.equal(credRes.isError, true);
    const travRes = await client.callTool('read_project_file', { path: '../outside.txt' });
    assert.equal(travRes.isError, true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
