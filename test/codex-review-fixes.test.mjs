import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LocalMcpClient } from '../src/runtime/mcp/mcp-client.ts';
import { PrivacyVault } from '../src/runtime/privacy/privacy-filter.ts';
import { localMainConnection } from '../src/runtime/providers/local-main-connection.ts';
import { liveStreamHub, withLiveWorkContext } from '../src/runtime/host/live-stream.ts';
import { WorkAuthority } from '../src/runtime/main/work-authority.ts';
import { MainJournal } from '../src/runtime/main/main-journal.ts';
import { WorkspaceFiles } from '../src/runtime/artifacts/workspace-files.ts';
import { loadTaskRoutingSheet, TaskPreferenceTracker, resolveTaskRoutingView } from '../src/runtime/main/task-routing.ts';

test('#2 & #12: MCP masks named password fields and object keys, and survives JSON null lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-fix-'));
  const seenLog = join(dir, 'seen.json');
  const script = join(dir, 'server.mjs');
  writeFileSync(script, `
    import readline from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'notifications/initialized') return;
      if (msg.method === 'initialize') {
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'inspect', description: 'inspect args', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        writeFileSync(${JSON.stringify(seenLog)}, JSON.stringify(msg.params.arguments), 'utf8');
        process.stdout.write('null\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(msg.params.arguments) }] } }) + '\\n');
      }
    });
  `, 'utf8');

  const client = new LocalMcpClient({ id: 'fix', command: process.execPath, args: [script], timeoutMs: 5000 });
  try {
    await client.connect();
    let entries = [];
    const vault = new PrivacyVault({ load: () => entries, save: v => { entries = v; } });
    const res = await client.callTool('inspect', {
      password: 'example-P4ssw0rd-value',
      metadata: { 'alice@example.com': 'user' },
    }, { privacy: { vault, rules: { terms: [] } } });

    const rawSeenByServer = readFileSync(seenLog, 'utf8');
    assert.ok(!rawSeenByServer.includes('example-P4ssw0rd-value'), 'Named password field must not reach MCP server unmasked');
    assert.ok(!rawSeenByServer.includes('alice@example.com'), 'Sensitive object key must not reach MCP server unmasked');
    assert.match(res.text, /example-P4ssw0rd-value/);
    assert.match(res.text, /alice@example\.com/);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#3 & #6: local SSE preserves split multi-byte UTF-8 and emits strictly attributed workId + generationId', async () => {
  const srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk1 = Buffer.from('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{"content":"你好"},"finish_reason":null}]}\n\n', 'utf8');
    // Split directly inside the 3-byte UTF-8 sequence of '你'
    const idx = chunk1.indexOf(Buffer.from('你', 'utf8')) + 1;
    res.write(chunk1.subarray(0, idx));
    setTimeout(() => {
      res.write(chunk1.subarray(idx));
      res.write('data: {"id":"c1","model":"Cyber-Frost-35B","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 10);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  const seenEvents = [];
  const unsub = liveStreamHub.subscribe(ev => seenEvents.push(ev));

  try {
    const conn = localMainConnection({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'Cyber-Frost-35B',
      contextWindow: 32768,
      maxTokens: 1024,
      reasoning: 'none',
      streaming: true,
    });
    const model = conn.models.getModel('local-openai', 'Cyber-Frost-35B');

    // Call wrapped in work-A context -> deltas attributed exclusively to work-A with generationId
    const s1 = withLiveWorkContext('work-A', () =>
      conn.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 1 }] }, { apiKey: 'local-no-secret' }),
    );
    const msg1 = await s1.result();
    const text1 = msg1.content.filter(p => p.type === 'text').map(p => p.text).join('');
    assert.equal(text1, '你好', 'Multi-byte UTF-8 split across TCP chunks must decode cleanly without U+FFFD');
    assert.ok(seenEvents.some(e => e.kind === 'delta' && e.workId === 'work-A' && typeof e.generationId === 'string' && e.text === '你好'));
    assert.ok(seenEvents.some(e => e.kind === 'delta-done' && e.workId === 'work-A'));

    // Call WITHOUT work context -> zero liveStreamHub broadcasts
    const before = seenEvents.length;
    const s2 = conn.models.streamSimple(model, { messages: [{ role: 'user', content: 'hi', timestamp: 2 }] }, { apiKey: 'local-no-secret' });
    await s2.result();
    assert.equal(seenEvents.length, before, 'Unattributed local calls must not broadcast to liveStreamHub');
  } finally {
    unsub();
    await new Promise(r => srv.close(r));
  }
});

test('#5: dev-projects-mcp rejects 8.3 short aliases', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-mcp-alias-'));
  mkdirSync(join(dir, 'app'), { recursive: true });
  writeFileSync(join(dir, 'app', 'credentials.json'), '{"secret":"no"}\n', 'utf8');
  const client = new LocalMcpClient({ id: 'dp', command: process.execPath, args: [resolve('scripts/dev-projects-mcp.mjs'), '--root', dir], timeoutMs: 5000 });
  try {
    await client.connect();
    const res = await client.callTool('read_project_file', { path: 'app/CREDEN~1.JSO' });
    assert.equal(res.isError, true);
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#13: WorkspaceFiles.restoreBackup rejects tampered backup bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mira-backup-verify-'));
  const wsRoot = join(dir, 'ws');
  const stateDir = join(dir, 'state');
  mkdirSync(wsRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(wsRoot, 'a.txt'), 'original\n', 'utf8');

  const authority = new WorkAuthority(join(stateDir, 'work.sqlite'));
  const journal = new MainJournal(join(stateDir, 'main.sqlite'), { id: 'g', provider: 'faux', model: 'faux-1', maxCalls: 10, expiresAt: Date.now() + 60000 });
  const work = authority.create('bak-verify');
  const binding = { workId: work.id, revision: work.revision };

  try {
    const ws = new WorkspaceFiles(authority, journal, binding, {
      root: wsRoot, files: ['a.txt'], writablePaths: ['a.txt'], execution: 'trusted-local',
      checks: [{ id: 'ok', description: 'ok', executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }],
    }, stateDir);
    ws.readFiles(['a.txt']);
    await ws.write([{ path: 'a.txt', bytes: Buffer.from('modified\n', 'utf8') }], 'read', { drafter: 'test' });
    const diffsBefore = ws.recentDiffs();
    assert.equal(diffsBefore[0].restorable, true);

    // Tamper with backup file on disk
    const records = journal.entries('workspace-write:');
    writeFileSync(records[0].files[0].backup, 'TAMPERED!\n', 'utf8');

    const diffsAfter = ws.recentDiffs();
    assert.equal(diffsAfter[0].restorable, false);
    assert.throws(() => ws.restoreBackup(diffsBefore[0].writeId, 'a.txt'), /workspace-backup-unavailable/);
  } finally {
    journal.close();
    authority.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#16 & #17: TaskPreferenceTracker preserves concurrent writers and never auto-shifts to paid OpenRouter', () => {
  let shared;
  const store = { load: () => shared, save: s => { shared = s; } };
  const trackerA = new TaskPreferenceTracker(store);
  const trackerB = new TaskPreferenceTracker(store);

  trackerA.recordSelection('creative-writing', 'claude-agent', 1);
  trackerA.recordSelection('creative-writing', 'claude-agent', 2);
  // B opened before A learned creative-writing, now records a different category
  trackerB.recordSelection('multi-file-code', 'pi-agent', 3);
  trackerB.recordSelection('multi-file-code', 'pi-agent', 4);

  const finalPrefs = trackerA.snapshot();
  assert.equal(finalPrefs.learned['creative-writing']?.route, 'claude-agent');
  assert.equal(finalPrefs.learned['multi-file-code']?.route, 'pi-agent');

  // Even if agy is 'conserve' and openrouter is 'abundant', never auto-shift to paid openrouter
  const sheet = loadTaskRoutingSheet();
  const emptyPrefs = { learned: {}, lastManual: {} };
  const view = resolveTaskRoutingView(sheet, emptyPrefs, { local: 'abundant', agy: 'conserve', openrouter: 'abundant' });
  const creative = view.find(t => t.id === 'creative-writing');
  assert.equal(creative?.recommended, 'agy', 'Eco fallback must never silently shift a subscription task to paid OpenRouter');
});
